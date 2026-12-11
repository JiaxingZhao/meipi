// 补齐式分析的判断规则，纯函数，侧边栏调用，全部可以在 node 里单测。
// 不碰 DOM、不碰 chrome，也不依赖时间。
//
// 为什么不每翻一屏就分析一批：阅读器每翻一屏都会往页面里补新页，每批只有一屏左右的内容，
// 批与批的分界太多，模型每次都要从头判断这一批的开头和结尾。现在改成当前屏后面已经分析好的页数
// 降到已加载页数的一半时，才把已加载、没分析的段落一次补齐，批变大，分界变少。
//
// 几个名词：
//   页：阅读器的一个页块，id 形如 Section19.xhtml-2503-1281，一屏通常 2 页。
//   待分析的页：有待分析段落的页。待分析段落是候选段落（selectCandidates 选出来的）去掉留后段落。
//   留后段落：本章已加载的最后一页上、又不在可见页上的候选段落。补齐时先不分析，作为这一批的后文
//     （prompt.js 里每批后面附的后文参考），留给下一次再分析。
//   ahead：可见页之后已加载的全部页，按书序。

import { compareChapters, pageOrder } from './points.js';

// 章节的先后比较函数。staticByChapter 是 points.js 的 staticPagesByChapter 返回的 Map，
// 键的插入顺序就是书序。两章都在表里时按它们在表里出现的先后，否则退回 compareChapters
// （按章节 id 里的数字比）。staticByChapter 为 null 或不是 Map 时全部退回 compareChapters。
export function chapterComparator(staticByChapter) {
  if (!(staticByChapter instanceof Map)) return compareChapters;
  const index = new Map();
  for (const cid of staticByChapter.keys()) index.set(cid, index.size);
  return (a, b) => {
    if (index.has(a) && index.has(b)) return index.get(a) - index.get(b);
    return compareChapters(a, b);
  };
}

// 把已加载的页按书序排好，返回页 id 数组。
//   pagesByChapter：Map(章节 id -> 页 id 数组)，侧边栏的 pagesByChapterMap()。
//   compare：章节比较函数。
// 先按 compare 排章，同一章内按页 id 里的起始偏移，再按页底像素。解析不了的页 id 丢掉，重复的只留一个。
export function orderLoadedPages(pagesByChapter, compare = compareChapters) {
  const seen = new Set();
  const rows = [];
  const lists = pagesByChapter instanceof Map ? [...pagesByChapter.values()] : [];
  for (const ids of lists) {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (seen.has(id)) continue;
      const o = pageOrder(id);
      if (!o) continue;
      seen.add(id);
      rows.push({ id, o });
    }
  }
  rows.sort((x, y) => compare(x.o.section, y.o.section) || x.o.begin - y.o.begin || x.o.bottom - y.o.bottom);
  return rows.map((r) => r.id);
}

// 本章已加载的最后一页：段落按书序给出，取最后一个 pageIds 非空的段落的最后一个页 id。没有返回 null。
export function lastLoadedPageId(paragraphs) {
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const ids = list[i] && Array.isArray(list[i].pageIds) ? list[i].pageIds : [];
    if (ids.length > 0) return ids[ids.length - 1];
  }
  return null;
}

// 留后段落的 id：candidates 里 pageIds 包含本章最后一页、并且 pageIds 和可见页没有交集的段落。
// 可见页上的段落读者马上要看，不能留。本章没有已加载的页（last 为 null）时返回空 Set。
export function heldIds(paragraphs, candidates, visiblePageIds) {
  const out = new Set();
  const last = lastLoadedPageId(paragraphs);
  if (last === null) return out;
  const visible = new Set(Array.isArray(visiblePageIds) ? visiblePageIds : []);
  for (const p of Array.isArray(candidates) ? candidates : []) {
    const ids = p && Array.isArray(p.pageIds) ? p.pageIds : [];
    if (ids.includes(last) && !ids.some((id) => visible.has(id))) out.add(p.id);
  }
  return out;
}

// 这些段落的 pageIds 的并集，返回 Set。
export function pagesOf(paragraphs) {
  const out = new Set();
  for (const p of Array.isArray(paragraphs) ? paragraphs : []) {
    if (p && Array.isArray(p.pageIds)) for (const id of p.pageIds) out.add(id);
  }
  return out;
}

// 现在要不要补齐分析，以及要分析哪几章。
//   order：orderLoadedPages 的结果。
//   visiblePageIds：当前可见页。
//   pendingPageIds：待分析的页，Set 或数组。
//   ratio：ahead 里已分析的页数降到 ahead 页数乘以这个比例（向下取整）以下时补齐。
//   force：true 时只要有待分析的页就分析，不看余量（保存设置、打开自动分析时用）。
// 返回 { analyze, reason, chapters, ahead, covered, contiguous, threshold, screen }：
//   chapters：要分析的章（章节 id，按书序，去重），analyze 为 false 时也给出，调试信息用。
//   ahead：可见页之后已加载的页数。covered：其中没有待分析段落的页数。
//   contiguous：从 ahead 开头起，连续没有待分析段落的页数。threshold：触发补齐的页数。screen：一屏有几页。
//   reason：
//     no-position  可见页是空的，或者一页都不在 order 里：不知道阅读位置，退回旧做法，有待分析的就分析
//     idle         可见页和 ahead 里都没有待分析的页，没有可发的，force 也不触发
//     visible      可见页里有待分析的页，读者马上要看
//     force        手动触发
//     low          ahead 里已分析的页数不超过 threshold，余量不足
//     next-screen  紧挨着的下一屏里有待分析的页（比如上次失败的段落），不补的话读者翻过去就看到没分析的
//     wait         余量够，等待
// 判断顺序固定：idle、visible、force、low、next-screen、wait。
//
// covered 看总数而不看连续的一段：留后的那一页在下一次翻页后会变成中间的一个待分析页，
// 如果只看连续的一段，留后会让每翻一屏就触发一次；看总数时，留后不影响触发的间隔。
// contiguous < screen 保证读者翻到的下一屏总是分析好的。
//
// 第一个可见页之前的页（包括上一章预加载的页）不参与：它们在读者的后面，不分析。
export function refillDecision({ order, visiblePageIds, pendingPageIds, ratio, force = false }) {
  const pending = pendingPageIds instanceof Set ? pendingPageIds : new Set(pendingPageIds || []);
  const ordered = Array.isArray(order) ? order : [];
  const visibleSet = new Set(Array.isArray(visiblePageIds) ? visiblePageIds : []);
  const visible = ordered.filter((id) => visibleSet.has(id));

  if (visible.length === 0) {
    const chapters = chaptersOf(ordered.filter((id) => pending.has(id)));
    return {
      analyze: pending.size > 0,
      reason: 'no-position',
      chapters,
      ahead: 0,
      covered: 0,
      contiguous: 0,
      threshold: 0,
      screen: 0,
    };
  }

  const screen = Math.max(1, visible.length);
  let lastVisibleAt = -1;
  ordered.forEach((id, i) => {
    if (visibleSet.has(id)) lastVisibleAt = i;
  });
  const ahead = ordered.slice(lastVisibleAt + 1);
  const covered = ahead.filter((id) => !pending.has(id)).length;
  let contiguous = 0;
  while (contiguous < ahead.length && !pending.has(ahead[contiguous])) contiguous += 1;
  const threshold = Math.floor((Number(ratio) || 0) * ahead.length);
  const chapters = chaptersOf([...visible, ...ahead].filter((id) => pending.has(id)));
  const numbers = { chapters, ahead: ahead.length, covered, contiguous, threshold, screen };

  if (chapters.length === 0) return { analyze: false, reason: 'idle', ...numbers };
  if (visible.some((id) => pending.has(id))) return { analyze: true, reason: 'visible', ...numbers };
  if (force) return { analyze: true, reason: 'force', ...numbers };
  if (covered <= threshold) return { analyze: true, reason: 'low', ...numbers };
  if (contiguous < screen) return { analyze: true, reason: 'next-screen', ...numbers };
  return { analyze: false, reason: 'wait', ...numbers };
}

// 一轮补齐分析结束后要不要再判断一次。summary 是 runAnalyze 的返回值（analyzer.analyzePending 的 { runs, error }，
// 没有书或没有页数据时是 null）。只有正常结束（有 summary、没有 error）时才再判断：
// 一轮进行中排上的段落算作已覆盖，这期间新加载的页可能没有排下一轮，不再判断的话要等下一次翻页才会分析。
// 出错结束时不判断，接口一直报错时不会反复请求。
export function recheckAfterRun(summary) {
  return Boolean(summary && typeof summary === 'object' && !summary.error);
}

// 页 id 所属的章节 id，按出现的先后，去重。
function chaptersOf(pageIds) {
  const out = [];
  for (const id of pageIds) {
    const o = pageOrder(id);
    if (o && !out.includes(o.section)) out.push(o.section);
  }
  return out;
}

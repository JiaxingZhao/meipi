// 补齐式分析的判断规则，纯函数，侧边栏调用，全部可以在 node 里单测。
// 不碰 DOM、不碰 chrome，也不依赖时间。
//
// 目标：读者翻到的内容在翻到之前已经分析好。从当前屏往后连续分析好的内容（余量）按屏数和字数一起算，
// 少于 2 屏或少于 1000 字（ANALYZE.leadScreens、leadChars）时，把已加载、没分析的段落一次补齐；
// 够了就等余量降下来再补，阅读器一次加载好几页时批次大一些，分界少一些。
// 只按屏数不够：图片多的屏几乎没有字，几秒就翻过去了，字数这一条会要求再往后多分析几屏。
// 插件只能分析阅读器已经放进页面的页，阅读器在当前屏后面只加载一两页时，余量到不了目标，
// 这时每来一页就分析一页。
//
// 几个名词：
//   页：阅读器的一个页块，id 形如 Section19.xhtml-2503-1281，一屏通常 2 页。
//   没分析的段落：还没有结果、失败次数没用完、不是半截开头的正文段落，不含正在分析的（这一轮已经排上的）。
//     其中可以发的是 selectCandidates 选出来的候选段落；半截结尾（最后一段可能还没加载完）现在发不了，
//     它所在的页同样不算分析好，等后面加载出来再发。
//   留后段落：本章已加载的最后一页上、又不在可见页上的候选段落。可以先不分析，作为这一批的后文
//     （prompt.js 里每批后面附的后文参考），留给下一次再分析。只有留下之后余量仍然够时才留，
//     否则读者翻过去就会看到没分析的页。
//   ahead：可见页之后已加载的全部页，按书序。
//   余量：从 ahead 开头起，连续没有"没分析的段落"的页，记页数和字数。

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

// 现在要不要补齐分析、要分析哪几章、留后段落这一次留不留。
//   order：orderLoadedPages 的结果。
//   visiblePageIds：当前可见页。
//   freePageIds：可以发的、不是留后段落的那些段落所在的页，Set 或数组。
//   heldPageIds：留后段落所在的页。留后时这一次不发，不留时和上面的一起发。
//   blockedPageIds：没分析、现在又发不了的段落（半截结尾）所在的页。
//     三者合起来是有没分析的段落的页，余量算到其中第一页为止。
//   pageChars：页 id -> 这一页的字数，Map 或普通对象；没有的页按 0 字算（比如只有图片的页）。
//   targetScreens、targetChars：余量的目标，少于 targetScreens 屏或少于 targetChars 字就补齐。
//   force：true 时只要有可发的就分析，不看余量（保存设置、打开自动分析时用）。
// 返回 { analyze, reason, chapters, hold, holding, screen, ahead, leadPages, leadChars, targetScreens, targetChars }：
//   chapters：要分析的章（章节 id，按书序，去重），只算可见页和 ahead 里有可发段落的章；analyze 为 false 时也给出，调试信息用。
//   hold：这一次留不留后。true 表示留后段落照常留着（调用方再看这一章要不要留后，见 sidepanel.js 的 holdFor）；
//     false 表示留后之后余量不够，这一次连同最后一页一起分析。
//   holding：ahead 里有留后段落的页，而且这一次留着，调试信息用。
//   screen：一屏有几页。ahead：可见页之后已加载的页数。leadPages、leadChars：余量的页数和字数。
//   reason：
//     no-position  可见页是空的，或者一页都不在 order 里：不知道阅读位置，退回旧做法，留后照常，有可发的就分析
//     idle         可见页和 ahead 里都没有可发的段落，force 也不触发。余量不够也是 idle：发不了的只能等
//     visible      可见页里有可发的段落，读者马上要看
//     force        手动触发
//     short        余量不够（少于 targetScreens 屏或少于 targetChars 字）
//     wait         余量够，等待
// 判断顺序固定：idle、visible、force、short、wait。idle 排在最前面，保证 analyze 为 true 时一定有可发的段落：
// 侧边栏在每轮分析正常结束后会再判断一次（recheckAfterRun），没有可发的还判定分析，就会一轮接一轮地空跑。
//
// 第一个可见页之前的页（包括上一章预加载的页）不参与：它们在读者的后面，不分析。
export function refillDecision({
  order,
  visiblePageIds,
  freePageIds,
  heldPageIds,
  blockedPageIds,
  pageChars,
  targetScreens,
  targetChars,
  force = false,
}) {
  const free = toSet(freePageIds);
  const held = toSet(heldPageIds);
  const blocked = toSet(blockedPageIds);
  const ordered = Array.isArray(order) ? order : [];
  const visibleSet = toSet(visiblePageIds);
  const visible = ordered.filter((id) => visibleSet.has(id));
  const wantScreens = nonNegative(targetScreens);
  const wantChars = nonNegative(targetChars);
  const charsOf = (id) => {
    const n = pageChars instanceof Map ? pageChars.get(id) : pageChars && typeof pageChars === 'object' ? pageChars[id] : undefined;
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  if (visible.length === 0) {
    const chapters = chaptersOf(ordered.filter((id) => free.has(id)));
    return {
      analyze: chapters.length > 0,
      reason: 'no-position',
      chapters,
      hold: true,
      holding: ordered.some((id) => held.has(id)),
      screen: 0,
      ahead: 0,
      leadPages: 0,
      leadChars: 0,
      targetScreens: wantScreens,
      targetChars: wantChars,
    };
  }

  const screen = visible.length;
  let lastVisibleAt = -1;
  ordered.forEach((id, i) => {
    if (visibleSet.has(id)) lastVisibleAt = i;
  });
  const ahead = ordered.slice(lastVisibleAt + 1);
  // 从 ahead 开头起，连续不满足 open 的页
  const lead = (open) => {
    let pages = 0;
    let chars = 0;
    for (const id of ahead) {
      if (open(id)) break;
      pages += 1;
      chars += charsOf(id);
    }
    return { pages, chars };
  };
  const enough = (l) => l.pages >= wantScreens * screen && l.chars >= wantChars;
  const now = lead((id) => free.has(id) || held.has(id) || blocked.has(id));
  // 留后：这一次把其余可发的都分析掉之后，没分析的只剩留后和半截结尾所在的页，这时余量仍然够才留
  const heldAhead = ahead.some((id) => held.has(id));
  const hold = !heldAhead || enough(lead((id) => held.has(id) || blocked.has(id)));
  const sendable = (id) => free.has(id) || (!hold && held.has(id));
  const chapters = chaptersOf([...visible, ...ahead].filter(sendable));
  const numbers = {
    chapters,
    hold,
    holding: hold && heldAhead,
    screen,
    ahead: ahead.length,
    leadPages: now.pages,
    leadChars: now.chars,
    targetScreens: wantScreens,
    targetChars: wantChars,
  };

  if (chapters.length === 0) return { analyze: false, reason: 'idle', ...numbers };
  if (visible.some(sendable)) return { analyze: true, reason: 'visible', ...numbers };
  if (force) return { analyze: true, reason: 'force', ...numbers };
  if (!enough(now)) return { analyze: true, reason: 'short', ...numbers };
  return { analyze: false, reason: 'wait', ...numbers };
}

function toSet(v) {
  return v instanceof Set ? v : new Set(Array.isArray(v) ? v : []);
}

// 有限的非负数返回它自己，否则返回 0
function nonNegative(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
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

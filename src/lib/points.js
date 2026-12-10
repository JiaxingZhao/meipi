// 要点、术语和自动整理相关的纯函数，侧边栏和 analyzer 共用，全部可以在 node 里单测。
// 不碰 DOM、不碰 chrome，也不依赖时间。
//
// 几个约定：
// 页 id 的格式是 <章节id>-<起始偏移>-<页底像素>（见 config.js 的 PAGE_ID_RE），
// 同一章里按起始偏移排序就是阅读顺序，章节之间按章节 id 里的数字排序。
// 段落 id 是 'p' + 章内字节偏移，不同章之间会重复，所以凡是跨章的地方都要带上章节 id。
// 要点是 { point, ids }，ids 是要点出自的段落 id。
// 要点的出处显示成阅读器的全书页码加页内第几段（如 p212-2），页码来自阅读器的页码表，
// 和窗口大小、字号无关，可以直接输进阅读器页脚的跳页框跳转，见下面"要点的出处"一节。

import { PAGE_ID_RE } from './config.js';

// 从页 id 解析出 { section, begin, bottom }：章节 id、起始偏移、页底像素。解析不了返回 null。
export function pageOrder(pageId) {
  const m = PAGE_ID_RE.exec(typeof pageId === 'string' ? pageId : '');
  if (!m) return null;
  return { section: m[1], begin: Number(m[2]), bottom: Number(m[3]) };
}

// 章节 id 里的第一段数字，用来给章节排序，如 Section0012.xhtml 得到 12。没有数字返回 null。
export function chapterOrder(chapterId) {
  const m = /\d+/.exec(typeof chapterId === 'string' ? chapterId : '');
  return m ? Number(m[0]) : null;
}

// 章节比较：两边都有数字且不同时按数字，否则按字符串。
export function compareChapters(a, b) {
  const oa = chapterOrder(a);
  const ob = chapterOrder(b);
  if (oa !== null && ob !== null && oa !== ob) return oa - ob;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// 把页 id 按书序排好（先章节，再起始偏移，再页底像素），解析不了的丢掉，去重。
function sortPages(pageIds) {
  const seen = new Set();
  const rows = [];
  for (const id of pageIds) {
    if (seen.has(id)) continue;
    const o = pageOrder(id);
    if (!o) continue;
    seen.add(id);
    rows.push({ id, o });
  }
  rows.sort(
    (x, y) => compareChapters(x.o.section, y.o.section) || x.o.begin - y.o.begin || x.o.bottom - y.o.bottom,
  );
  return rows.map((r) => r.id);
}

function toSet(value) {
  return value instanceof Set ? value : new Set(value || []);
}

// 屏的范围，返回参与的页 id 列表（按书序）。
//   scope：'screen' 只取当前可见页；'screen2' 取当前可见页，加上它们前面紧挨着的、数量相同的页。
//     别的取值（包括 'chapter'）这里不处理，返回空数组。
//   visiblePageIds：当前可见页。
//   pagesByChapter：Map(章节id -> 页 id 数组)，只含已经加载的页。
// screen2 可以跨到上一章的末尾；前面没有页（第一屏，或可见页还没加载进来）时只返回可见页。
export function screenScope(scope, visiblePageIds, pagesByChapter) {
  if (scope !== 'screen' && scope !== 'screen2') return [];
  const visible = sortPages(visiblePageIds || []);
  if (scope === 'screen' || visible.length === 0) return visible;
  const loaded = [];
  if (pagesByChapter) for (const ids of pagesByChapter.values()) loaded.push(...ids);
  const all = sortPages(loaded);
  const first = all.indexOf(visible[0]);
  if (first <= 0) return visible;
  return [...all.slice(Math.max(0, first - visible.length), first), ...visible];
}

// 取 pageIds 与集合有交集的段落（标题段落也算，调用方按 kind 再筛）。
export function paragraphsOnPages(paragraphs, pageIdSet) {
  const set = toSet(pageIdSet);
  return (paragraphs || []).filter((p) => p && Array.isArray(p.pageIds) && p.pageIds.some((id) => set.has(id)));
}

// 取 ids 与集合有交集的要点，按 ids 里最小的段落位置排序（位置相同或没有位置的保持原来的先后）。
//   starts：段落 id -> 段落起始偏移，Map 或普通对象，由调用方传入。
export function pointsForParagraphs(keyPoints, idSet, starts) {
  const set = toSet(idSet);
  const startOf = (id) => {
    let v;
    if (starts instanceof Map) v = starts.get(id);
    else if (starts && typeof starts === 'object' && Object.hasOwn(starts, id)) v = starts[id];
    return Number.isFinite(v) ? v : null;
  };
  const rows = [];
  (keyPoints || []).forEach((kp, index) => {
    if (!kp || typeof kp.point !== 'string' || !Array.isArray(kp.ids)) return;
    if (!kp.ids.some((id) => set.has(id))) return;
    let pos = Infinity;
    for (const id of kp.ids) {
      const s = startOf(id);
      if (s !== null && s < pos) pos = s;
    }
    rows.push({ kp, pos, index });
  });
  rows.sort((a, b) => (a.pos === b.pos ? a.index - b.index : a.pos - b.pos));
  return rows.map((r) => r.kp);
}

// ---------- 要点的出处：阅读器的全书页码和页内第几段 ----------
// 段落 id 是给程序用的，读者看不懂，所以显示给读者的出处是"全书第几页 - 这一页上第几段"，如 p212-2。
// 页码是阅读器自己的全书页码，就是页脚"212 / 353"里的数字，来自阅读器的页码表（静态页码），
// 和窗口大小、字号无关，可以直接输进页脚的跳页框跳转。
// 页码表的每一项是 { cid, pageNum, startOffset, endOffset }：cid 是章节 id，pageNum 是全书页码，
// startOffset、endOffset 是章内偏移，和页 id、段落 id 用的是同一套偏移。一章最后一页的 endOffset 可能是 -1。

// 页码表最多接受这么多项，超过时整张表视为无效。
const STATIC_PAGES_MAX = 20000;
// 章节 id 的长度上限。
const STATIC_CID_MAX = 200;

// 整理阅读器的页码表：只保留合法的项，每项只复制 cid、pageNum、startOffset、endOffset 四个字段，保持原来的顺序。
//   合法：cid 是非空字符串（不超过 200 字），pageNum 是正整数，startOffset 是非负有限数，
//   endOffset 是有限数，并且等于 -1 或不小于 startOffset。
//   raw 不是数组，或者超过 20000 项时返回空数组。
export function normalizeStaticPages(raw) {
  if (!Array.isArray(raw) || raw.length > STATIC_PAGES_MAX) return [];
  const out = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue;
    const { cid, pageNum, startOffset, endOffset } = it;
    if (typeof cid !== 'string' || cid.length === 0 || cid.length > STATIC_CID_MAX) continue;
    if (!Number.isInteger(pageNum) || pageNum <= 0) continue;
    if (!Number.isFinite(startOffset) || startOffset < 0) continue;
    if (!Number.isFinite(endOffset) || (endOffset !== -1 && endOffset < startOffset)) continue;
    out.push({ cid, pageNum, startOffset, endOffset });
  }
  return out;
}

// 页码表按章节分开：Map(章节 id -> 这一章的项数组)，每一章内部保持表里的顺序。pages 不是数组时返回空 Map。
export function staticPagesByChapter(pages) {
  const out = new Map();
  if (!Array.isArray(pages)) return out;
  for (const it of pages) {
    if (!it) continue;
    const list = out.get(it.cid);
    if (list) list.push(it);
    else out.set(it.cid, [it]);
  }
  return out;
}

// 一个章内偏移落在这一章的第几项（chapterPages 的下标），找不到或 offset 不是有限数返回 -1。
// 规则照抄阅读器自己把位置换成页码的写法：依次看每一项，第一个满足"endOffset 为 -1 或 offset 不大于 endOffset"的就是。
export function staticPageIndex(chapterPages, offset) {
  if (!Array.isArray(chapterPages) || !Number.isFinite(offset)) return -1;
  for (let i = 0; i < chapterPages.length; i++) {
    const it = chapterPages[i];
    if (it && (it.endOffset === -1 || offset <= it.endOffset)) return i;
  }
  return -1;
}

// 返回 Map(段落 id -> { page, para })，page 是阅读器的全书页码，para 是这一页上的第几段（从 1 开始）。
//   chapterPages：这一章的页码表项（staticPagesByChapter 的一项），为空时返回空 Map。
//   paragraphs：调用方整理好的数组，每项 { id, start, end, heading, partial }，按 start 从小到大。
//     start、end 是章内偏移，end 是段落最后一个字之后的位置；heading 为 true 的是标题；
//     partial 为 true 的是段首没加载全的段落。
//   标题不计数也没有位置；段首没加载全的段落计数（它确实出现在那一页上），但自己没有位置；
//   但如果它的起点落在另一个段落的范围里，它只是那个段落的后半截，不再重复计数；
//   start 不是有限数、或者查不到页的段落跳过。
//   para 的数法：先看有没有从前面的页延续到这一页的段落，有的话它占这一页的第 1 位，
//   然后这一页上起始偏移落在本页的段落按 start 从小到大排在后面。
//   和读者看着这一页从上往下数的结果一致：上一页延续下来的算第 1 段，这一页新开始的第一个段落是第 2 段。
export function staticLocations(chapterPages, paragraphs) {
  const out = new Map();
  if (!Array.isArray(chapterPages) || chapterPages.length === 0 || !Array.isArray(paragraphs)) return out;
  const rows = [];
  for (const p of paragraphs) {
    if (!p || p.heading === true || !Number.isFinite(p.start)) continue;
    const first = staticPageIndex(chapterPages, p.start);
    if (first < 0) continue;
    rows.push({ p, first });
  }
  rows.sort((a, b) => a.p.start - b.p.start);
  // 段首没加载全的段落，如果起点落在另一个段落的范围里，它只是那个段落的后半截，已经被那个段落计过数，不再单独计数。
  // 侧边栏重开之后就是这种情况：前面已经分析过的段落按原来的起点记在分析结果里，
  // 而新的分段里，它在第一个加载的页上的那一截成了一个独立的、段首没加载全的段落。
  const isFragment = (p) =>
    p.partial === true && rows.some((r) => r.p !== p && Number.isFinite(r.p.end) && r.p.start < p.start && p.start < r.p.end);
  const kept = rows.filter((r) => !isFragment(r.p));

  // 有段落从前面的页延续过来的页（chapterPages 的下标）
  const continued = new Set();
  for (const { p, first } of kept) {
    if (!Number.isFinite(p.end) || p.end <= p.start) continue;
    const last = staticPageIndex(chapterPages, p.end - 1);
    for (let k = first + 1; k <= last; k++) continued.add(k);
  }

  const counted = new Map(); // 页下标 -> 这一页上已经数过的新开始的段落数
  for (const { p, first } of kept) {
    const n = (counted.get(first) || 0) + 1;
    counted.set(first, n);
    if (p.partial === true) continue;
    out.set(p.id, { page: chapterPages[first].pageNum, para: n + (continued.has(first) ? 1 : 0) });
  }
  return out;
}

// 章内页码版本（分析结果里记录的 page、para 目前还用它）：
// 返回 Map(段落 id -> { page, para })，page 是章内页码（从 1 开始），para 是这一页上的第几段（从 1 开始）。
//   只有正文段落（kind 为 'text'）、段首已经加载全（partialStart 为 false）、
//   firstPageIndex 是有限数字的段落才有位置；标题段落和段首没加载全的段落没有。
//   para 的数法：看这个段落起始页（pageIds[0]）上出现的所有正文段落，按书序数它排第几。
//   从上一页延续下来的段落占这一页的第 1 位（不管它的段首有没有加载全），这一页新开始的第一个段落是第 2 段，
//   和读者看着这一页从上往下数的结果一致；标题不计数。
//   results 是可选的 { 段落id: 结果 }：结果 label 为 heading 的段落（字号和正文一样、分段时没认出来、
//   由模型标出的小标题）和 kind 为 'heading' 的一样，不计数也没有位置；不传时只认 kind。
//   paragraphs 必须是书序（segment.js 的输出就是）。输入不是数组时返回空 Map。
export function paragraphLocations(paragraphs, results) {
  const out = new Map();
  if (!Array.isArray(paragraphs)) return out;
  const res = results && typeof results === 'object' ? results : {};
  const isHeading = (id) => Object.hasOwn(res, id) && Boolean(res[id]) && res[id].label === 'heading';
  const perPage = new Map(); // 页 id -> 到目前为止出现在这一页上的正文段落数
  for (const p of paragraphs) {
    if (!p || p.kind !== 'text' || !Array.isArray(p.pageIds) || p.pageIds.length === 0) continue;
    if (isHeading(p.id)) continue;
    for (const id of new Set(p.pageIds)) perPage.set(id, (perPage.get(id) || 0) + 1);
    if (p.partialStart === true || !Number.isFinite(p.firstPageIndex)) continue;
    out.set(p.id, { page: p.firstPageIndex + 1, para: perPage.get(p.pageIds[0]) });
  }
  return out;
}

// 位置的显示文字，如 p5-2。位置无效时返回空字符串。
export function formatLocation(loc) {
  if (!loc || !Number.isFinite(loc.page) || !Number.isFinite(loc.para)) return '';
  return `p${loc.page}-${loc.para}`;
}

// 一个要点后面显示的出处文字，没有可显示的内容时返回 null。
//   ids：要点出自的段落 id，去重后按 startOf 排序，取最靠前的、有位置的那个作为"第一次提及"。
//   locOf(id)：段落 id -> { page, para }，没有位置返回 null。
//   startOf(id)：段落 id -> 起始偏移（数字），未知返回 null；未知的排在后面，保持原来的先后。
//   有位置：只有一处提及时是 p5-2，多处时是 p5-2 等 3 处（3 是去重后的段落数）。
//   没有位置：多处提及时只显示 3 处，只有一处时返回 null。
export function pointRef(ids, locOf, startOf) {
  const order = mentionOrder(ids, startOf);
  if (order.length === 0) return null;
  const text = formatLocation(firstLocated(order, locOf));
  const n = order.length;
  if (text) return n > 1 ? `${text} 等 ${n} 处` : text;
  return n > 1 ? `${n} 处` : null;
}

// 要点的 ids 去重，按 startOf 排成书序，返回 id 数组；起始偏移未知的排在后面，保持原来的先后。
function mentionOrder(ids, startOf) {
  const unique = [...new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [])];
  const startFn = typeof startOf === 'function' ? startOf : () => null;
  const rows = unique.map((id, index) => {
    const s = startFn(id);
    return { id, index, start: Number.isFinite(s) ? s : Infinity };
  });
  rows.sort((a, b) => (a.start === b.start ? a.index - b.index : a.start < b.start ? -1 : 1));
  return rows.map((r) => r.id);
}

// 按顺序找第一个有位置的段落，返回它的位置 { page, para }，都没有返回 null。
function firstLocated(order, locOf) {
  const locFn = typeof locOf === 'function' ? locOf : () => null;
  for (const id of order) {
    const loc = locFn(id);
    if (formatLocation(loc)) return loc;
  }
  return null;
}

// 要点"第一次提及"的位置 { page, para }：和 pointRef 取的是同一处，没有位置时返回 null。参数同 pointRef。
export function pointFirstLocation(ids, locOf, startOf) {
  return firstLocated(mentionOrder(ids, startOf), locOf);
}

// 位置的说明文字，给出处文字做悬停提示用，如"全书第 212 页的第 2 段，可在阅读器页脚的页码处输入 212 跳转"。
// 位置无效时返回空字符串。
export function locationHint(loc) {
  if (!formatLocation(loc)) return '';
  return `全书第 ${loc.page} 页的第 ${loc.para} 段，可在阅读器页脚的页码处输入 ${loc.page} 跳转`;
}

// 跳过理由里的段落 id（如"重复 p8426 的观点"）读者看不懂，显示前换成全书页码。纯函数，不改存储里的原始理由。
//   reason：模型给的跳过理由；不是字符串时返回空字符串。
//   locOf(id)：段落 id -> { page, para }，没有位置返回 null（同 pointRef）。
//   isKnown：判断一个 id 是不是这一章已知的段落，可以是函数、Set 或数组，不传时都算未知。
//     它的作用是区分"这一章的段落但没有位置"和"根本不是这一章的 id"：前者换成"前文"，后者原样保留。
//     有位置的 id 不用再查 isKnown，直接换成位置。
// 只认 p 加数字、前后都不是字母或数字的 id（p84261 是另一个 id，不会被当成 p8426 的一部分，英文单词里的 p 也不算）。
// 模型习惯在 id 两边加空格（"重复 p8426 的观点"）。换成页码时空格保留，页码是字母数字，和中文之间留空格好读；
// 换成"前文"时去掉两边的空格，否则显示成"重复 前文 的观点"。
export function reasonWithPages(reason, locOf, isKnown) {
  if (typeof reason !== 'string') return '';
  const locFn = typeof locOf === 'function' ? locOf : () => null;
  let known = () => false;
  if (typeof isKnown === 'function') known = isKnown;
  else if (isKnown instanceof Set) known = (id) => isKnown.has(id);
  else if (Array.isArray(isKnown)) known = (id) => isKnown.includes(id);
  return reason.replace(/( *)(?<![A-Za-z0-9])(p\d+)(?![A-Za-z0-9])( *)/g, (match, lead, id, trail) => {
    const text = formatLocation(locFn(id));
    if (text) return `${lead}${text}${trail}`;
    return known(id) ? '前文' : match;
  });
}

// 要点按提及次数（去重后的 ids 个数）从多到少排，次数相同的保持原来的先后。返回新数组，不修改输入。
// ids 不是数组的要点按 0 次算。
export function sortByMentions(points) {
  const count = (kp) => (kp && Array.isArray(kp.ids) ? new Set(kp.ids).size : 0);
  const rows = (Array.isArray(points) ? points : []).map((kp, index) => ({ kp, index, n: count(kp) }));
  rows.sort((a, b) => b.n - a.n || a.index - b.index);
  return rows.map((r) => r.kp);
}

// ---------- 术语 ----------

// 末尾的括号部分（全角或半角），如"贝叶斯定理（Bayes' theorem）"里的括号。
const TRAILING_PAREN_RE = /\s*[（(][^（）()]*[）)]\s*$/;

// 只把 ASCII 大写字母转成小写，其他字符不动。
function lowerAscii(text) {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

// 术语的匹配键：去掉末尾括号部分，ASCII 字母不区分大小写。去掉括号后为空时用原词。
export function termKey(term) {
  const t = typeof term === 'string' ? term.trim() : '';
  const stripped = t.replace(TRAILING_PAREN_RE, '').trim();
  return lowerAscii(stripped || t);
}

// 返回匹配键出现在 text 里的术语，保持传入的先后。terms 的每一项至少有 term 字段。
export function termsInText(terms, text) {
  const hay = lowerAscii(String(text ?? ''));
  if (!hay) return [];
  const out = [];
  for (const t of terms || []) {
    if (!t) continue;
    const key = termKey(t.term);
    if (key && hay.includes(key)) out.push(t);
  }
  return out;
}

// ---------- 章末判断 ----------

// 某一章已加载的页里按书序排最后的那一页，没有时返回 null。
export function lastPageOf(pagesByChapter, chapterId) {
  if (!pagesByChapter || !chapterId) return null;
  const own = sortPages(pagesByChapter.get(chapterId) || []);
  return own.length ? own[own.length - 1] : null;
}

// 判断某一章是不是已经读到结尾。下面任一条成立就返回 true：
//   1. 可见页里有这一章已知的最后一页，并且有更靠后章节的页是在这一页之后才加载进来的
//   2. 可见页里同时有这一章和更靠后章节的页
//   3. prevChapterId 就是这一章，离开它时可见页里有它已知的最后一页（prevLeftAtEnd 为 true），
//      并且当前所在的章节（第一个可见页所属的章）在它之后
// pageSeq：Map(页 id -> 收到这一页的先后序号)，由调用方在收到页数据时记下。
// 第 1 条要求"后面章节的页加载得更晚"，第 3 条要求"离开时在最后一页"，都是为了排除两种误判：
//   之前跳到过后面的章节（那些页早就加载了），回到这一章快速翻页时，阅读器还没来得及加载后面的页；
//   从目录跳到后面的章节时，这一章其实没读完。
// 第 1 条依赖阅读器怎么预加载，没有在浏览器里验证过。
export function chapterEnded({ chapterId, visiblePageIds, pagesByChapter, prevChapterId, prevLeftAtEnd = false, pageSeq }) {
  if (!chapterId) return false;
  const visible = (visiblePageIds || []).map((id) => ({ id, o: pageOrder(id) })).filter((v) => v.o);
  const isLater = (section) => compareChapters(section, chapterId) > 0;

  const showsLater = visible.some((v) => isLater(v.o.section));
  if (showsLater && visible.some((v) => v.o.section === chapterId)) return true;
  if (prevChapterId === chapterId && prevLeftAtEnd === true && visible.length > 0 && isLater(visible[0].o.section)) {
    return true;
  }

  const last = lastPageOf(pagesByChapter, chapterId);
  const seqOf = (id) => (pageSeq instanceof Map && Number.isFinite(pageSeq.get(id)) ? pageSeq.get(id) : null);
  const lastSeq = last ? seqOf(last) : null;
  if (last && lastSeq !== null && visible.some((v) => v.id === last)) {
    for (const [ch, ids] of pagesByChapter) {
      if (!isLater(ch) || !Array.isArray(ids)) continue;
      if (ids.some((id) => seqOf(id) !== null && seqOf(id) > lastSeq)) return true;
    }
  }
  return false;
}

// ---------- 最近一次整理 ----------

// session.rolling 和 session.checklist 里 at 较新的那个（时间相同取清单），统一成
//   { kind: 'rolling' | 'checklist', points: [{ point, ids }], covered, chapterEnd, overview, at }
// 两个都没有时返回 null。covered 是这次整理已经覆盖的要点文字。
export function latestSummary(session) {
  const s = session || {};
  const strings = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);
  const roll = s.rolling && typeof s.rolling === 'object' ? s.rolling : null;
  const list = s.checklist && typeof s.checklist === 'object' ? s.checklist : null;
  const rollAt = roll && Number.isFinite(roll.at) ? roll.at : -Infinity;
  const listAt = list && Number.isFinite(list.at) ? list.at : -Infinity;
  if (list && listAt >= rollAt) {
    const items = Array.isArray(list.checklist) ? list.checklist : [];
    return {
      kind: 'checklist',
      points: items
        .filter((it) => it && typeof it.point === 'string')
        .map((it) => ({ point: it.point, ids: strings(it.paragraphIds) })),
      covered: strings(list.covered),
      chapterEnd: list.chapterEnd === true,
      overview: typeof list.overview === 'string' ? list.overview : '',
      at: list.at,
    };
  }
  if (roll) {
    const items = Array.isArray(roll.points) ? roll.points : [];
    return {
      kind: 'rolling',
      points: items.filter((it) => it && typeof it.point === 'string').map((it) => ({ point: it.point, ids: strings(it.ids) })),
      covered: strings(roll.covered),
      chapterEnd: false,
      overview: '',
      at: roll.at,
    };
  }
  return null;
}

// 看过的要点里，文字不在最近一次整理的 covered 里的那些。summary 为 null 时全部返回。
export function uncoveredPoints(seenPoints, summary) {
  const list = seenPoints || [];
  if (!summary) return [...list];
  const covered = new Set(summary.covered || []);
  return list.filter((p) => !covered.has(p.point));
}

// ---------- 整理触发 ----------

// 判断某一章现在要不要自动整理，返回 'end'（章末整理）、'merge'（中途整理）或 null。
//   checklist：这一章的 session.checklist，没有为 null。已经有章末清单（chapterEnd 为 true）就不再整理。
//   ended：chapterEnded 的结果。
//   isCurrent：这一章是不是当前所在的章，中途整理只对当前章做。
//   seenCount：这一章看过的要点数；uncoveredCount：其中还没被最近一次整理覆盖的数。
//   endFailed：这一章的章末整理失败过，失败后不自动重试，等用户手动点按钮。
//   mergeFailedAt：上次中途整理失败时 uncovered 的数量（没失败过为 null），数量增加之后才再试。
//   minPoints：章末整理要求看过的要点数超过它；mergeThreshold：中途整理要求没覆盖的要点数达到它。
export function nextConsolidation({
  checklist,
  ended,
  isCurrent,
  seenCount,
  uncoveredCount,
  endFailed = false,
  mergeFailedAt = null,
  minPoints,
  mergeThreshold,
}) {
  if (checklist && checklist.chapterEnd === true) return null;
  if (ended && !endFailed && seenCount > minPoints) return 'end';
  if (isCurrent && uncoveredCount >= mergeThreshold && (mergeFailedAt == null || uncoveredCount > mergeFailedAt)) return 'merge';
  return null;
}

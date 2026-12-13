// 小节划分。纯函数，不依赖 DOM 和 chrome。
//
// 重点句（3 级）不是每段各挑一句，而是按小节选：一节通常 1 句，最多 2 句。
// 这里负责把一章的段落按书序划成小节，并判断哪些小节已经可以请模型选重点。
//
// 输入的 paragraphs 是 segment.js 的输出：kind 为 'heading' 或 'text'，
// 正文段落带 id、text、partialStart、partialEnd。
// segment.js 只按字号认小标题，字号和正文一样的小标题会是 kind 为 'text' 的段落；
// 模型分析之后如果把它标成 heading（见 validate.js），传入 results 就能把它当作小标题处理。

import { ANALYZE } from './config.js';

function limitOf(maxChars) {
  return Number.isFinite(maxChars) && maxChars > 0 ? maxChars : ANALYZE.sectionMaxChars;
}

// 把集合参数统一成 Set：接受 Set、数组，或者以 id 为键的对象（比如 session.sectionTops）。
function toSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  if (value && typeof value === 'object') return new Set(Object.keys(value));
  return new Set();
}

// 段落 p 是不是已经被一条起点更靠前的结果完全盖住：results 里有一条结果 r，r.start < p.start 且 r.end >= p.end。
// 正确分段出来的段落互不重叠，出现这种情况，说明 p 的文字已经作为前面那段的一部分分析过了，p 是当初页不全时
// 切出来的碎片（见 analyzer.js 的 coveredResults）。这样的段落不再分析，在小节里也算有着落：
// 否则碎片的结果刚被清掉，它又会被当成新段落分析一次，分析完又被清掉，反复发请求。
// p 自己有结果时这里不管，调用方先判断。start、end 不是有限数的段落和结果都不算。
export function coveredByResult(p, results) {
  if (!p || !Number.isFinite(p.start) || !Number.isFinite(p.end)) return false;
  for (const r of Object.values(results && typeof results === 'object' ? results : {})) {
    if (r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.start < p.start && r.end >= p.end) return true;
  }
  return false;
}

// 这个段落 id 的结果是不是模型标出来的小标题（label 为 heading）。
function isHeadingResult(results, id) {
  return Boolean(results && typeof results === 'object' && Object.hasOwn(results, id) && results[id] && results[id].label === 'heading');
}

// 把一章的段落按书序划成小节，返回 [{ id, heading, ids, closedByHeading }]。
//   小标题（kind 为 'heading'）是小节的边界。heading 是这一节前面最近的小标题文字，
//     没有（章首、第一个小标题之前的正文）时为 null。
//   results 是可选的 { 段落id: 结果 }：一个 kind 为 'text' 的段落，如果它的结果 label 是 'heading'，
//     就完全按 kind 为 'heading' 处理：是小节边界，heading 文字取它的 text，不进任何小节的 ids。
//     不传 results 时，行为和只认 kind 的时候完全一样。
//   id 是小节第一个正文段落的 id，ids 是这一节所有正文段落的 id，按书序。
//   一节里的正文累计字数（p.text.length）达到 maxChars 时，在这个段落之后切开：
//     前面算一节，后面开始新的一节，新节的 heading 沿用同一个小标题。
//   closedByHeading：这一节后面是否还有内容，也就是这一节是否已经结束。
//     后面出现了小标题，或者因为字数被切开的：true；这一章最后一节：false。
//   只有小标题、没有正文的位置不产生小节。
//
// 已知的局限：用户往回翻页，补充轮加载了前面的段落之后，按字数切开的位置可能会移动，
// 新切出的小节可能和已经处理过的小节重叠（小节 id 不同，但内容有交叠）。这种情况不特殊处理，
// 最坏的结果是重叠的部分又被选一次重点。
// 靠 results 认出的小标题也一样：它的结果可能在所在小节处理过之后才出现（小节名单是批次发出之前列的，
// 和它同批的段落当时还没有结果），这时原来的一节会被它切成两节，后半节的 id 和已处理的小节对不上。
// 同样不特殊处理，最坏的结果是后半节又被选一次重点。
export function sectionsOf(paragraphs, { maxChars, results } = {}) {
  const limit = limitOf(maxChars);
  const out = [];
  let heading = null;
  let cur = null;
  let chars = 0;
  for (const p of paragraphs || []) {
    if (!p) continue;
    if (p.kind === 'heading' || (p.kind === 'text' && isHeadingResult(results, p.id))) {
      if (cur) cur.closedByHeading = true;
      cur = null;
      chars = 0;
      const text = typeof p.text === 'string' ? p.text.trim() : '';
      heading = text || null;
      continue;
    }
    if (p.kind !== 'text') continue;
    if (!cur) {
      cur = { id: p.id, heading, ids: [], closedByHeading: false };
      out.push(cur);
      chars = 0;
    }
    cur.ids.push(p.id);
    chars += typeof p.text === 'string' ? p.text.length : 0;
    if (chars >= limit) {
      cur.closedByHeading = true;
      cur = null;
      chars = 0;
    }
  }
  return out;
}

// 返回现在可以请模型选重点的小节（sectionsOf 的元素，书序）。必须同时满足：
//   1. 已经结束：closedByHeading 为 true，或者它是最后一节且 chapterEnd 为 true。
//   2. 每个正文段落都有着落，满足下面任意一条：
//        results 里已有结果；
//        在 batchIds 里，也就是这一批正要发送的段落；
//        永远不会分析：partialStart 为 true，或者 failures[id] 已达到 maxFailures，
//          或者已经被一条起点更靠前的结果完全盖住（见 coveredByResult）。
//      partialEnd 的段落不算有着落，除非它有结果或者在 batchIds 里。
//   3. 不在 done 里。done 是已经处理过的小节 id，Set、数组或以小节 id 为键的对象都行。
//   4. 至少有一个段落不是"永远不会分析"的：整节都没法分析的小节没有东西可选。
//
// 选项：
//   results：{ 段落id: 结果 }；failures：{ 段落id: 失败次数 }；maxFailures：失败多少次后不再分析
//   done、batchIds、chapterEnd、maxChars：见上。batchIds 是 Set 或数组。
export function readySections(
  paragraphs,
  { results = {}, failures = {}, maxFailures = ANALYZE.maxFailures, done, batchIds, chapterEnd = false, maxChars } = {},
) {
  const doneSet = toSet(done);
  const batch = toSet(batchIds);
  const res = results && typeof results === 'object' ? results : {};
  const fail = failures && typeof failures === 'object' ? failures : {};
  const byId = new Map();
  for (const p of paragraphs || []) if (p && p.kind === 'text') byId.set(p.id, p);

  return sectionsOf(paragraphs, { maxChars, results: res }).filter((s) => {
    if (doneSet.has(s.id)) return false;
    if (!s.closedByHeading && chapterEnd !== true) return false;
    let analyzable = false;
    for (const id of s.ids) {
      if (Object.hasOwn(res, id) || batch.has(id)) {
        analyzable = true;
        continue;
      }
      const p = byId.get(id);
      const never = Boolean(p && p.partialStart) || (fail[id] || 0) >= maxFailures || coveredByResult(p, res);
      if (!never) return false; // 还没有着落：没结果、不在这一批里，将来还会分析
    }
    return analyzable;
  });
}

// 当前阅读位置所在小节的"本节重点"状态，给侧边栏显示用。
//   paragraphId：阅读位置上的正文段落 id（可见页上的第一个正文段落）。
//   选项：results、failures、maxFailures、maxChars 同 readySections；
//     sectionTops：session.sectionTops，有记录的小节就是处理过了，记录里的 picks 是真正标成 3 级的句子；
//     inflight：正在请求选重点的小节 id（Set 或数组），由 analyzer 的 getInflightSections 给出；
//     chapterEnd：这一章是否已经读完，默认 false（侧边栏不知道，章节切换之后才会按读完处理）。
// 返回 null（段落不在任何小节里），或者 { section, kind, count, pct }：
//   section：这个小节；pct：这一节已分析的段落占比，0 到 100 的整数；count：已标出的句数（只有 marked 时有意义）。
//   kind 按下面的顺序判断：
//     marked      已有记录，至少标出 1 句
//     none        已有记录，没有标出句子
//     requesting  没有记录，正在请求
//     waiting     已经结束，但还有段落没分析
//     ready       已经结束，段落都有着落，还没有请求（比如没开自动分析，或者马上就要发出）
//     open        还没有结束，等后面的内容加载
export function sectionTopStatus(
  paragraphs,
  paragraphId,
  { results = {}, failures = {}, maxFailures = ANALYZE.maxFailures, sectionTops, inflight, chapterEnd = false, maxChars } = {},
) {
  const res = results && typeof results === 'object' ? results : {};
  const section = sectionsOf(paragraphs, { maxChars, results: res }).find((s) => s.ids.includes(paragraphId));
  if (!section) return null;
  const fail = failures && typeof failures === 'object' ? failures : {};
  const byId = new Map();
  for (const p of paragraphs || []) if (p && p.kind === 'text') byId.set(p.id, p);

  const analyzed = section.ids.filter((id) => Object.hasOwn(res, id)).length;
  const pct = Math.round((analyzed / section.ids.length) * 100);
  const out = (kind, count = 0) => ({ section, kind, count, pct });

  const record = sectionTops && typeof sectionTops === 'object' && Object.hasOwn(sectionTops, section.id) ? sectionTops[section.id] : null;
  if (record) {
    const picks = Array.isArray(record.picks) ? record.picks.length : 0;
    return picks > 0 ? out('marked', picks) : out('none');
  }
  if (toSet(inflight).has(section.id)) return out('requesting');
  if (!section.closedByHeading && chapterEnd !== true) return out('open');
  const landed = section.ids.every((id) => {
    if (Object.hasOwn(res, id)) return true;
    const p = byId.get(id);
    return Boolean(p && p.partialStart) || (fail[id] || 0) >= maxFailures || coveredByResult(p, res);
  });
  return landed ? out('ready') : out('waiting');
}

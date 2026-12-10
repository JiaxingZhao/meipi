// 小节划分。纯函数，不依赖 DOM 和 chrome。
//
// 重点句（3 级）不是每段各挑一句，而是按小节选：一节通常 1 句，最多 2 句。
// 这里负责把一章的段落按书序划成小节，并判断哪些小节已经可以请模型选重点。
//
// 输入的 paragraphs 是 segment.js 的输出：kind 为 'heading' 或 'text'，
// 正文段落带 id、text、partialStart、partialEnd。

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

// 把一章的段落按书序划成小节，返回 [{ id, heading, ids, closedByHeading }]。
//   小标题（kind 为 'heading'）是小节的边界。heading 是这一节前面最近的小标题文字，
//     没有（章首、第一个小标题之前的正文）时为 null。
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
export function sectionsOf(paragraphs, { maxChars } = {}) {
  const limit = limitOf(maxChars);
  const out = [];
  let heading = null;
  let cur = null;
  let chars = 0;
  for (const p of paragraphs || []) {
    if (!p) continue;
    if (p.kind === 'heading') {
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
//        永远不会分析：partialStart 为 true，或者 failures[id] 已达到 maxFailures。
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

  return sectionsOf(paragraphs, { maxChars }).filter((s) => {
    if (doneSet.has(s.id)) return false;
    if (!s.closedByHeading && chapterEnd !== true) return false;
    let analyzable = false;
    for (const id of s.ids) {
      if (Object.hasOwn(res, id) || batch.has(id)) {
        analyzable = true;
        continue;
      }
      const p = byId.get(id);
      const never = Boolean(p && p.partialStart) || (fail[id] || 0) >= maxFailures;
      if (!never) return false; // 还没有着落：没结果、不在这一批里，将来还会分析
    }
    return analyzable;
  });
}

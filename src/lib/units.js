// 切句：把一个段落里的字切成句子级的单元，供提示词编号和正文划线使用。
// 纯函数，不依赖 DOM 和 chrome。
//
// 输入 chars：段落里每个字 { c, o, l }（字符、offset、字节长度），顺序与段落正文一致。
// 输出 units：[{ start, end, text }]，按顺序。
//   start：单元里第一个非空白字的 o
//   end：单元里最后一个非空白字的 o + l
//   text：去掉首尾空白后的文字（中间的空白保留）
//
// 内部全程用 chars 的下标区间 [a, b) 表示单元，最后输出时才算 start、end、text，
// 所以行内标签造成的 offset 跳变不会影响结果，start 和 end 一定是真实字的 offset。

import { SENTENCE } from './config.js';

// 句末标点。省略号单独处理，因为连续的省略号当一个整体。
const END_MARKS = new Set(['。', '！', '？', '；', '!', '?', ';']);
const ELLIPSIS = '…';
// 句末标点后面紧跟的收尾符号，归入前一句：
// 直引号 "、」、』、全角右括号、半角右括号、】、》、右单引号 ’、右双引号 ”、直单引号 '
const CLOSERS = new Set(['"', '」', '』', '）', ')', '】', '》', '’', '”', "'"]);
// 长句里再切分句的位置：逗号和冒号，全角半角都算。
const CLAUSE_MARKS = new Set(['，', ',', '：', ':']);

// 一个字符串里的每个码点都属于 set 才算（空串不算）。阅读器里一个 text 节点通常只有一个字，
// 但万一有多个码点，也能按整体判断。
function onlyOf(c, set) {
  if (typeof c !== 'string' || c === '') return false;
  for (const ch of c) if (!set.has(ch)) return false;
  return true;
}

function isEndMark(c) {
  if (typeof c !== 'string' || c === '') return false;
  for (const ch of c) if (!END_MARKS.has(ch) && ch !== ELLIPSIS) return false;
  return true;
}

function isEllipsis(c) {
  if (typeof c !== 'string' || c === '') return false;
  for (const ch of c) if (ch !== ELLIPSIS) return false;
  return true;
}

function isBlank(c) {
  return typeof c !== 'string' || /^\s*$/.test(c);
}

// 去掉区间两端的空白字，返回新的 [a, b)。全是空白时返回 a === b。
function trimRange(chars, a, b) {
  let s = a;
  let e = b;
  while (s < e && isBlank(chars[s].c)) s += 1;
  while (e > s && isBlank(chars[e - 1].c)) e -= 1;
  return [s, e];
}

// 区间去掉首尾空白后的字数，按字符（码点）计。
function lenOf(chars, a, b) {
  const [s, e] = trimRange(chars, a, b);
  let n = 0;
  for (let i = s; i < e; i++) n += Array.from(chars[i].c).length;
  return n;
}

// 第 1 步：按句末标点切。返回 [a, b) 区间列表，覆盖整个 chars。
function splitSentences(chars) {
  const ranges = [];
  const n = chars.length;
  let begin = 0;
  let i = 0;
  while (i < n) {
    if (!isEndMark(chars[i].c)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    if (isEllipsis(chars[i].c)) {
      while (j < n && isEllipsis(chars[j].c)) j += 1; // 连续的省略号当一个整体
    }
    while (j < n && onlyOf(chars[j].c, CLOSERS)) j += 1; // 收尾符号归入这一句
    ranges.push([begin, j]);
    begin = j;
    i = j;
  }
  if (begin < n) ranges.push([begin, n]);
  return ranges;
}

// 第 2 步：把一个长句在逗号、冒号处切成分句，标点留在前一分句末尾，
// 再从左往右贪心合并：当前块加上下一个分句不超过 maxChars 就合并，否则另起一块。
// 单个分句本身超长时就让它超长。
// 第 3 步紧接在后面，只在这一个长句的块之间做：字数少于 minClauseChars 的块并入前一块，
// 第一块太短时并入后一块。合并之后可以超过 maxChars，宁可长一点，也不留读不懂的半句。
// minClauseChars 为 0 时这一步什么都不做。
function splitLong(chars, a, b, maxChars, minClauseChars) {
  const clauses = [];
  let begin = a;
  for (let i = a; i < b; i++) {
    if (onlyOf(chars[i].c, CLAUSE_MARKS)) {
      clauses.push([begin, i + 1]);
      begin = i + 1;
    }
  }
  if (begin < b) clauses.push([begin, b]);

  const blocks = [];
  for (const [ca, cb] of clauses) {
    const last = blocks[blocks.length - 1];
    if (last && lenOf(chars, last[0], cb) <= maxChars) last[1] = cb;
    else blocks.push([ca, cb]);
  }
  return mergeShort(chars, blocks, minClauseChars);
}

function isBlankRange(chars, a, b) {
  const [s, e] = trimRange(chars, a, b);
  return s === e;
}

// 第 4 步：只有空白的单元并入前一个单元；没有前一个时并入后一个。
function mergeBlank(chars, units) {
  const out = [];
  for (const [a, b] of units) {
    if (out.length > 0 && isBlankRange(chars, a, b)) out[out.length - 1][1] = b;
    else out.push([a, b]);
  }
  if (out.length > 1 && isBlankRange(chars, out[0][0], out[0][1])) {
    out[1][0] = out[0][0];
    out.shift();
  }
  return out;
}

// 第 3 步和第 5 步共用：字数少于 minChars 的单元并入前一个单元；没有前一个（第一个单元太短）时并入后一个。
// 第 3 步传入的是同一个长句的块和 minClauseChars，第 5 步传入的是全段的单元和 minChars。
function mergeShort(chars, units, minChars) {
  const out = [];
  for (const [a, b] of units) {
    if (out.length > 0 && lenOf(chars, a, b) < minChars) out[out.length - 1][1] = b;
    else out.push([a, b]);
  }
  if (out.length > 1 && lenOf(chars, out[0][0], out[0][1]) < minChars) {
    out[1][0] = out[0][0];
    out.shift();
  }
  return out;
}

// 切句。规则按顺序执行：
//   1. 按句末标点切（。！？；!?; 和省略号，连续的省略号当一个整体，后面紧跟的收尾符号归入这一句）
//   2. 字数超过 maxChars 的句子，在逗号、冒号处切成分句再贪心合并
//   3. 同一个长句切出来的块之间，字数少于 minClauseChars 的块并入前一块，没有前一块时并入后一块
//      （不跨句子；合并后可以超过 maxChars；opts 里没有 minClauseChars 时按 0 处理，不做这一步）
//   4. 只有空白的单元并入相邻单元（放在第 5 步前面做，这样 minChars 为 0 时也成立）
//   5. 字数少于 minChars 的单元并入前一个单元，没有前一个时并入后一个（这一步跨句子）
// 没有任何句末标点的段落整段是一个句子，同样走第 2、3 步。空输入和全是空白的输入返回 []。
export function splitUnits(chars, opts = SENTENCE) {
  if (!Array.isArray(chars) || chars.length === 0) return [];
  if (isBlankRange(chars, 0, chars.length)) return [];
  const { maxChars, minChars, minClauseChars = 0 } = opts;

  let units = [];
  for (const [a, b] of splitSentences(chars)) {
    if (lenOf(chars, a, b) > maxChars) units.push(...splitLong(chars, a, b, maxChars, minClauseChars));
    else units.push([a, b]);
  }
  units = mergeBlank(chars, units);
  units = mergeShort(chars, units, minChars);

  return units.map(([a, b]) => {
    const [s, e] = trimRange(chars, a, b);
    return {
      start: chars[s].o,
      end: chars[e - 1].o + chars[e - 1].l,
      text: chars
        .slice(s, e)
        .map((x) => x.c)
        .join(''),
    };
  });
}

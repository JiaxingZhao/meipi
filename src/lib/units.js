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
// 分号不算句末：分号前后常常是同一个意思的两面（"有些……；有些……"），切开之后读者只看到一半。
// v0.26 以前分号算句末，这样的句子会切成两个编号，本节重点只选中其中一个。
const END_MARKS = new Set(['。', '！', '？', '!', '?']);
const ELLIPSIS = '…';
// 句末标点后面紧跟的收尾符号，归入前一句：
// 直引号 "、」、』、全角右括号、半角右括号、】、》、〉、右单引号 ’、右双引号 ”、直单引号 '
const CLOSERS = new Set(['"', '」', '』', '）', ')', '】', '》', '〉', '’', '”', "'"]);
// 长句里再切分句的位置分两级：先在分号处切；切出来的块还超过 maxChars，再在逗号、冒号处切。
// 全角半角都算。
const SEMICOLONS = new Set(['；', ';']);
const CLAUSE_MARKS = new Set(['，', ',', '：', ':']);

// 成对的括号，切句时尽量不在括号里面切开。种类分开，只有同一种类的开括号和收尾括号才能配对：
// 书名号《》是一种，单书名号〈〉是一种，圆括号是一种（全角（）和半角()算同一种，可以混着配，
// 排版里"（1934—1941)"这样的写法不少见），方头括号【】是一种。
// 引号（“”‘’「」『』和直引号）不算：引用的话可能很长，需要在里面切。
// 键必须是单个括号字符。一个 text 节点里有多个码点时查不到，当作普通字，和判断标点的方式一致。
const BRACKET_OPEN = new Map([
  ['《', 'book'],
  ['〈', 'single'],
  ['（', 'paren'],
  ['(', 'paren'],
  ['【', 'square'],
]);
const BRACKET_CLOSE = new Map([
  ['》', 'book'],
  ['〉', 'single'],
  ['）', 'paren'],
  [')', 'paren'],
  ['】', 'square'],
]);
// 第 1 步（按句末标点切）只管书名号：书名里的问号、句号不是句末。
const SENTENCE_BRACKETS = new Set(['book', 'single']);
// 第 2 步（长句里按分号、逗号、冒号切）四种括号都管。
const CLAUSE_BRACKETS = new Set(['book', 'single', 'paren', 'square']);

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

// 在 chars 的下标区间 [a, b) 里给括号配对，返回受保护的字下标集合（Set）：
// 括号里面的字，切句时不能当切分点。kinds 是要管的括号种类，其余种类的括号当普通字。
// 配对规则：
//   遇到开括号入栈。遇到收尾括号时，从栈顶往下找同种类的开括号：
//   找到了，就把它和它上面没配上的开括号一起弹出，记下这一对；找不到，忽略这个收尾括号。
//   扫完以后栈里剩下的开括号都没配上，不起作用。
//   所以"（《A，B）》"里（和）配对，《被丢掉，》被忽略。
// 一对括号里面的字数（去掉首尾空白，按码点计）不超过 maxChars 时，括号里的字都受保护；
// 超过时这一对不保护，照旧可以切，但里面嵌套的、不超长的括号仍然各自保护。
function guardedIndexes(chars, a, b, kinds, maxChars) {
  const guarded = new Set();
  const stack = []; // 还没配上的开括号：{ index, kind }
  for (let i = a; i < b; i++) {
    const c = chars[i].c;
    const openKind = BRACKET_OPEN.get(c);
    if (openKind !== undefined) {
      if (kinds.has(openKind)) stack.push({ index: i, kind: openKind });
      continue;
    }
    const closeKind = BRACKET_CLOSE.get(c);
    if (closeKind === undefined || !kinds.has(closeKind)) continue;
    let k = stack.length - 1;
    while (k >= 0 && stack[k].kind !== closeKind) k -= 1;
    if (k < 0) continue; // 没有能配的开括号
    const open = stack[k].index;
    stack.length = k; // 弹出这个开括号和它上面没配上的开括号
    if (lenOf(chars, open + 1, i) <= maxChars) {
      for (let j = open + 1; j < i; j++) guarded.add(j);
    }
  }
  return guarded;
}

// 第 1 步：按句末标点切。返回 [a, b) 区间列表，覆盖整个 chars。
// 书名号《》、〈〉里面不超过 maxChars 字时，里面的句末标点不算句末，不在书名中间切开。
// 圆括号和方头括号在这一步不管：括号里以句号结尾通常是完整的插入句，在收尾括号后面切开是对的。
function splitSentences(chars, maxChars) {
  const ranges = [];
  const n = chars.length;
  const guarded = guardedIndexes(chars, 0, n, SENTENCE_BRACKETS, maxChars);
  let begin = 0;
  let i = 0;
  while (i < n) {
    if (!isEndMark(chars[i].c) || guarded.has(i)) {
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

// 在 [a, b) 里按 marks 里的标点切开，标点留在前一块末尾；guarded 里的下标不算切分点。
// absorbClosers 为真时，标点后面紧跟的收尾符号（CLOSERS）也归入前一块。
function cutAt(chars, a, b, marks, guarded, absorbClosers) {
  const pieces = [];
  let begin = a;
  let i = a;
  while (i < b) {
    if (!onlyOf(chars[i].c, marks) || guarded.has(i)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    if (absorbClosers) while (j < b && onlyOf(chars[j].c, CLOSERS)) j += 1;
    pieces.push([begin, j]);
    begin = j;
    i = j;
  }
  if (begin < b) pieces.push([begin, b]);
  return pieces;
}

// 从左往右贪心合并：当前块加上下一块不超过 maxChars 就合并，否则另起一块。单独一块超长时就让它超长。
function mergeGreedy(chars, pieces, maxChars) {
  const blocks = [];
  for (const [pa, pb] of pieces) {
    const last = blocks[blocks.length - 1];
    if (last && lenOf(chars, last[0], pb) <= maxChars) last[1] = pb;
    else blocks.push([pa, pb]);
  }
  return blocks;
}

// 第 2 步：把一个长句切成块，分两级：
//   先在分号处切开（分号后面紧跟的收尾符号归入前一块，和以前分号算句末时一样），贪心合并；
//   合并后还超过 maxChars 的块，再在它里面的逗号、冒号处切开、贪心合并。逗号、冒号的块不跨分号合并。
// 这样长句优先在分号处断开，不会为了凑满 maxChars 在分号后面那半句的逗号处断开。
// 标点都留在前一块末尾。
// 成对括号里面的分号、逗号、冒号不算切分点：书名号、单书名号、圆括号、方头括号四种都管，
// 括号只在这一个句子 [a, b) 里配对，跨句子的括号配不上，不保护；
// 括号里面超过 maxChars 字时这一对照旧切，括号没配上对时也照旧切。
// 第 3 步紧接在后面，只在这一个长句的块之间做：字数少于 minClauseChars 的块并入前一块，
// 第一块太短时并入后一块。合并之后可以超过 maxChars，宁可长一点，也不留读不懂的半句。
// minClauseChars 为 0 时这一步什么都不做。
function splitLong(chars, a, b, maxChars, minClauseChars) {
  const guarded = guardedIndexes(chars, a, b, CLAUSE_BRACKETS, maxChars);
  const blocks = [];
  for (const [sa, sb] of mergeGreedy(chars, cutAt(chars, a, b, SEMICOLONS, guarded, true), maxChars)) {
    if (lenOf(chars, sa, sb) > maxChars) {
      blocks.push(...mergeGreedy(chars, cutAt(chars, sa, sb, CLAUSE_MARKS, guarded, false), maxChars));
    } else {
      blocks.push([sa, sb]);
    }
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
//   1. 按句末标点切（。！？!? 和省略号，连续的省略号当一个整体，后面紧跟的收尾符号归入这一句；分号不算句末）
//      书名号《》、〈〉配上对、里面不超过 maxChars 字时，里面的句末标点不算句末，不在书名中间切开；
//      没配上对的书名号、里面超过 maxChars 字的书名号，里面的句末标点照旧切。
//      圆括号和方头括号在这一步保持原样，不管：括号里以句号结尾通常是完整的插入句，在收尾括号后面切开是对的
//   2. 字数超过 maxChars 的句子，先在分号处切开再贪心合并；还超过 maxChars 的块，再在逗号、冒号处切开再贪心合并
//      《》〈〉（）()【】配上对、里面不超过 maxChars 字时，里面的分号、逗号、冒号不算切分点
//      （括号只在这一个句子里配对；没配上对、或者里面超过 maxChars 字时照旧切）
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
  for (const [a, b] of splitSentences(chars, maxChars)) {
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

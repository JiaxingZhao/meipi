import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitUnits } from '../src/lib/units.js';
import { SENTENCE } from '../src/lib/config.js';

// 把一段文字变成 splitUnits 的输入：每个字 { c, o, l }，offset 从 start 起按 step 递增。
// jumps：{ 字序号: 额外字节 }，模拟行内标签造成的 offset 跳变。
function toChars(text, { start = 0, step = 3, jumps = {} } = {}) {
  let o = start;
  return Array.from(text).map((c, i) => {
    if (jumps[i]) o += jumps[i];
    const ch = { c, o, l: step };
    o += step;
    return ch;
  });
}

const texts = (units) => units.map((u) => u.text);
const len = (s) => Array.from(s).length;
// n 个没有任何标点的字
const filler = (n) => '甲乙丙丁戊己庚辛壬癸'.repeat(Math.ceil(n / 10)).slice(0, n);

test('SENTENCE 的默认阈值', () => {
  assert.deepEqual(SENTENCE, { maxChars: 80, minChars: 8, minClauseChars: 20 });
});

test('按句末标点切分：。！？!? 都算，start 和 end 是单元里真实字的 offset', () => {
  const marks = ['。', '！', '？', '!', '?'];
  const sentences = marks.map((m, i) => `这是第${'一二三四五'[i]}句话说完了${m}`); // 每句 10 个字
  const chars = toChars(sentences.join(''), { start: 100 });
  const units = splitUnits(chars);
  assert.deepEqual(texts(units), sentences);
  units.forEach((u, i) => {
    assert.equal(u.start, 100 + i * 30);
    assert.equal(u.end, 100 + (i + 1) * 30);
  });
});

// ---------- 分号（v0.26 起不算句末）----------

// 分号前后是同一个意思的两面，v0.26 以前切成两个编号，本节重点只选中前一半。
const TWO_SIDES = '这条规律在两个方向上都成立：有些事情我们在实践中做得很好，却讲不清其中的道理；有些事情我们讲得头头是道，却在实践中总是做不好。';

test('分号：不超过 maxChars 的句子里有分号也不切开，全角半角都一样', () => {
  assert.ok(len(TWO_SIDES) <= SENTENCE.maxChars);
  const units = splitUnits(toChars(TWO_SIDES, { start: 30 }));
  assert.deepEqual(texts(units), [TWO_SIDES]);
  assert.deepEqual([units[0].start, units[0].end], [30, 30 + len(TWO_SIDES) * 3]);

  const half = '前面一半说的是这件事情;后面一半说的是另外一件事情。';
  assert.deepEqual(texts(splitUnits(toChars(half))), [half]);
});

test('分号：超过 maxChars 的句子先在分号处切开，不会为了凑满 maxChars 在分号后面那半句的逗号处切开', () => {
  const left = filler(20) + '，' + filler(19) + '；'; // 41 字
  const right = filler(20) + '，' + filler(39) + '。'; // 61 字
  const text = left + right;
  assert.equal(len(text), 102);
  assert.deepEqual(texts(splitUnits(toChars(text))), [left, right]);
  // 分号如果和逗号同级，贪心合并会切成 62 字和 40 字，断在分号后面那半句的逗号处
  const flat = filler(20) + '，' + filler(19) + '，' + right;
  assert.deepEqual(splitUnits(toChars(flat)).map((u) => len(u.text)), [62, 40]);
});

test('分号：分号切出来的块贪心合并，合并后不超过 maxChars 的几块是一个编号', () => {
  const part = filler(30) + '；'; // 31 字
  const units = splitUnits(toChars(part + part + filler(30) + '。'));
  assert.deepEqual(units.map((u) => len(u.text)), [62, 31]);
  assert.ok(units[0].text.endsWith('；'));
});

test('分号：分号切出来的块还超过 maxChars 时，再在它里面的逗号处切', () => {
  const left = filler(44) + '，' + filler(44) + '；'; // 90 字
  const right = filler(29) + '。'; // 30 字
  const units = splitUnits(toChars(left + right));
  assert.deepEqual(units.map((u) => len(u.text)), [45, 45, 30]);
  assert.ok(units[1].text.endsWith('；'));
  assert.equal(units[2].text, right);
});

test('分号：长句里分号后面太短的半句并回前一块（minClauseChars），不再单独成为一个编号', () => {
  const text = filler(70) + '；' + filler(14) + '。'; // 71 字加 15 字
  assert.deepEqual(splitUnits(toChars(text)).map((u) => len(u.text)), [86]);
});

test('分号：后面紧跟的收尾符号归入前一块；成对括号里的分号不算切分点', () => {
  const quoted = '他说：“' + filler(40) + '；”';
  const rest = filler(50) + '。';
  assert.deepEqual(texts(splitUnits(toChars(quoted + rest))), [quoted, rest]);

  // 圆括号里 11 字，不超过 maxChars，里面的分号受保护；全句 94 字也没有别的切分点，整句一个编号
  const paren = filler(40) + '（' + filler(5) + '；' + filler(5) + '）' + filler(40) + '。';
  assert.equal(len(paren), 94);
  assert.deepEqual(texts(splitUnits(toChars(paren))), [paren]);
});

test('句末标点后紧跟的收尾符号归入前一句', () => {
  const cases = [
    ['他说：“这件事情就这样定了。”然后他转身走了出去。', ['他说：“这件事情就这样定了。”', '然后他转身走了出去。']],
    ['他说：「这件事情就这样定了。」然后他转身走了出去。', ['他说：「这件事情就这样定了。」', '然后他转身走了出去。']],
    ['他说：『这件事情就这样定了。』然后他转身走了出去。', ['他说：『这件事情就这样定了。』', '然后他转身走了出去。']],
    ['这件事情就这样定了（没有人反对。）然后他转身走了出去。', ['这件事情就这样定了（没有人反对。）', '然后他转身走了出去。']],
    ['这件事情就这样定了(没有人反对。)然后他转身走了出去。', ['这件事情就这样定了(没有人反对。)', '然后他转身走了出去。']],
    // 书名号里的句末标点不再切开句子，这一类用例放在后面"括号里不切"一节
    ['他读了一遍【这件事情就这样定了。】然后他转身走了出去。', ['他读了一遍【这件事情就这样定了。】', '然后他转身走了出去。']],
    ['他说：‘这件事情就这样定了。’然后他转身走了出去。', ['他说：‘这件事情就这样定了。’', '然后他转身走了出去。']],
    ['他说："这件事情就这样定了。"然后他转身走了出去。', ['他说："这件事情就这样定了。"', '然后他转身走了出去。']],
    ["他说：'这件事情就这样定了。'然后他转身走了出去。", ["他说：'这件事情就这样定了。'", '然后他转身走了出去。']],
    // 单书名号的收尾〉也算：没配上对（或者里面超过 maxChars 字）时句号照旧是句末，〉归入前一句
    ['他读了一遍这件事情就这样定了。〉然后他转身走了出去。', ['他读了一遍这件事情就这样定了。〉', '然后他转身走了出去。']],
    // 连续几个收尾符号一起归入前一句
    ['他问：“你真的这样想吗？”）然后他转身走了出去。', ['他问：“你真的这样想吗？”）', '然后他转身走了出去。']],
  ];
  for (const [text, expected] of cases) {
    assert.deepEqual(texts(splitUnits(toChars(text))), expected, text);
  }
});

test('收尾符号只在句末标点之后才归入前一句，其余位置不影响切分', () => {
  // 句中的引号不是句末，不切
  const units = splitUnits(toChars('他说“好”然后转身走了出去，没有再回头。'));
  assert.equal(units.length, 1);
});

test('省略号：连续的省略号当一个整体，后面的收尾符号一起归入这一句', () => {
  const units = splitUnits(toChars('这件事情说来话长……后来的事情大家都知道了。'));
  assert.deepEqual(texts(units), ['这件事情说来话长……', '后来的事情大家都知道了。']);

  const single = splitUnits(toChars('这件事情说来话长…后来的事情大家都知道了。'));
  assert.deepEqual(texts(single), ['这件事情说来话长…', '后来的事情大家都知道了。']);

  const quoted = splitUnits(toChars('他说：“这件事情说来话长……”后来的事情大家都知道了。'));
  assert.deepEqual(texts(quoted), ['他说：“这件事情说来话长……”', '后来的事情大家都知道了。']);

  // minChars 设为 0 时不会靠"短单元并入前一个"掩盖差别：连续的省略号确实是一个整体，不会被切成两个单元
  const raw = splitUnits(toChars('这件事情说来话长……后来的事情大家都知道了。'), { maxChars: 40, minChars: 0 });
  assert.deepEqual(texts(raw), ['这件事情说来话长……', '后来的事情大家都知道了。']);
});

// 下面几条长句测试是按 maxChars 为 40 设计的，显式传旧阈值（不带 minClauseChars），保留它们验证的切分和合并规则。
const OLD_OPTS = { maxChars: 40, minChars: 8 };

test('长句：在逗号、冒号处切成分句，再从左往右贪心合并，每块不超过 maxChars', () => {
  // 每个分句 13 个字（12 个字加一个逗号），最后一个分句以句号结尾
  const clause = (end) => '甲乙丙丁戊己庚辛壬癸子丑' + end;
  const text = clause('，') + clause('，') + clause('，') + clause('，') + clause('。'); // 65 字
  assert.equal(len(text), 65);
  const units = splitUnits(toChars(text), OLD_OPTS);
  // 13 + 13 + 13 = 39 不超过 40，再加一个 13 就是 52，另起一块
  assert.deepEqual(units.map((u) => len(u.text)), [39, 26]);
  assert.equal(units.map((u) => u.text).join(''), text);
  assert.ok(units[0].text.endsWith('，'), '标点留在前一分句末尾');
  assert.ok(units[1].text.endsWith('。'));
  assert.ok(units.every((u) => len(u.text) <= OLD_OPTS.maxChars));
});

test('长句：合并的边界是刚好等于 maxChars 可以合并，多一个字就不行', () => {
  const body = (n, end) => '甲乙丙丁戊己庚辛壬癸'.repeat(5).slice(0, n - 1) + end;
  // 20 + 20 = 40，刚好等于上限，合并
  const equal = splitUnits(toChars(body(20, '，') + body(20, '，') + body(20, '。')), OLD_OPTS);
  assert.deepEqual(equal.map((u) => len(u.text)), [40, 20]);
  // 20 + 21 = 41，不合并；21 + 20 = 41，也不合并
  const over = splitUnits(toChars(body(20, '，') + body(21, '，') + body(20, '。')), OLD_OPTS);
  assert.deepEqual(over.map((u) => len(u.text)), [20, 21, 20]);
});

test('长句：冒号和半角逗号冒号也能切分', () => {
  const part = (end) => '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'.slice(0, 19) + end; // 20 个字
  const units = splitUnits(toChars(part(':') + part(',') + part('：') + part('。')), OLD_OPTS);
  assert.deepEqual(units.map((u) => len(u.text)), [40, 40]);
  assert.ok(units[0].text.endsWith(','));
  assert.ok(units[1].text.endsWith('。'));
});

test('长句：没有任何句末标点的段落整段是一个句子，照样按逗号切', () => {
  const part = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'.slice(0, 19) + '，'; // 20 个字
  const units = splitUnits(toChars(part.repeat(4)), OLD_OPTS);
  assert.deepEqual(units.map((u) => len(u.text)), [40, 40]);
});

test('长句：单个分句本身超长时就让它超长，没有逗号的长句不切', () => {
  const longClause = '甲乙丙丁戊己庚辛壬癸'.repeat(5); // 50 个字，没有任何标点
  const noPunct = splitUnits(toChars(longClause + '。'), OLD_OPTS);
  assert.equal(noPunct.length, 1);
  assert.equal(len(noPunct[0].text), 51);

  // 第一个分句 50 字超长，保持完整；后面的分句各自合并
  const mixed = splitUnits(toChars(longClause + '，' + '后面是一个普通的分句，' + '最后一个分句结束了。'), OLD_OPTS);
  assert.equal(len(mixed[0].text), 51);
  assert.equal(mixed.length, 2);
  assert.equal(mixed[1].text, '后面是一个普通的分句，最后一个分句结束了。');
});

// ---------- 长句切开后不留半句（minClauseChars）----------

const SHOT = '对短期交易者来说，止损应该近一些，而长期交易的止损可以宽松很多，这是一条交易规律。';

test('minClauseChars：用户截图里的 41 字长句，默认阈值下是一个单元，不再只剩"这是一条交易规律。"', () => {
  assert.equal(len(SHOT), 41);
  const units = splitUnits(toChars(SHOT, { start: 100 }));
  assert.deepEqual(texts(units), [SHOT]);
  assert.deepEqual([units[0].start, units[0].end], [100, 100 + 41 * 3]);
});

test('minClauseChars：旧阈值（不带 minClauseChars）会把同一句切成 32 字和 9 字，带上之后 9 字的尾巴并回前一块，结果超过 maxChars 也可以', () => {
  const before = splitUnits(toChars(SHOT), { maxChars: 40, minChars: 8 });
  assert.deepEqual(before.map((u) => len(u.text)), [32, 9]);
  const after = splitUnits(toChars(SHOT), { maxChars: 40, minChars: 8, minClauseChars: 20 });
  assert.deepEqual(texts(after), [SHOT]);
  assert.ok(len(after[0].text) > 40);
});

test('minClauseChars：第一个块太短（没有前一个块）时并入后一个块', () => {
  const text = filler(12) + '，' + filler(69) + '。'; // 13 字加 70 字，合起来 83 字，超过 maxChars 80
  assert.equal(len(text), 83);
  // 不带 minClauseChars 时 13 + 70 超过 80，各自一块
  assert.deepEqual(splitUnits(toChars(text), { maxChars: 80, minChars: 8 }).map((u) => len(u.text)), [13, 70]);
  // 默认阈值：13 字的第一块并入后一块
  const units = splitUnits(toChars(text, { start: 10 }));
  assert.deepEqual(texts(units), [text]);
  assert.deepEqual([units[0].start, units[0].end], [10, 10 + 83 * 3]);
});

test('minClauseChars：块刚好等于 minClauseChars 时不合并，少一个字就合并', () => {
  const long = filler(69) + '，'; // 70 字
  // 尾块 20 字：70 + 20 = 90 超过 maxChars，两块；20 不少于 minClauseChars，不合并
  const tail20 = splitUnits(toChars(long + filler(19) + '。'));
  assert.deepEqual(tail20.map((u) => len(u.text)), [70, 20]);
  // 尾块 19 字：并回前一块，89 字
  const tail19 = splitUnits(toChars(long + filler(18) + '。'));
  assert.deepEqual(tail19.map((u) => len(u.text)), [89]);
  // 第一块也一样：20 字不合并，19 字并入后一块
  const head20 = splitUnits(toChars(filler(19) + '，' + filler(69) + '。'));
  assert.deepEqual(head20.map((u) => len(u.text)), [20, 70]);
  const head19 = splitUnits(toChars(filler(18) + '，' + filler(69) + '。'));
  assert.deepEqual(head19.map((u) => len(u.text)), [89]);
});

test('minClauseChars：只在同一个长句内部合并，不跨句子；短的独立句子只受 minChars 管', () => {
  const shortSentence = filler(11) + '。'; // 12 字，不少于 minChars（8），少于 minClauseChars（20）
  // 后面跟一个长句，两个块各 45 字
  const longSentence = filler(44) + '，' + filler(44) + '。'; // 90 字
  const units = splitUnits(toChars(shortSentence + longSentence));
  assert.deepEqual(units.map((u) => len(u.text)), [12, 45, 45]);
  assert.equal(units[0].text, shortSentence);

  // 长句的第一块太短时，并入它自己的后一块，不会往前并进那个短句
  const shortHead = filler(12) + '，' + filler(69) + '。'; // 13 字加 70 字
  const mixed = splitUnits(toChars(shortSentence + shortHead));
  assert.deepEqual(mixed.map((u) => len(u.text)), [12, 83]);
  assert.equal(mixed[0].text, shortSentence);

  // 短句在长句后面也一样：长句最后一块够长，短句不会并进长句
  const after = splitUnits(toChars(longSentence + shortSentence));
  assert.deepEqual(after.map((u) => len(u.text)), [45, 45, 12]);
});

test('minClauseChars：没有这一项或为 0 时不做这一步，和旧行为一致', () => {
  assert.deepEqual(splitUnits(toChars(SHOT), { maxChars: 40, minChars: 8, minClauseChars: 0 }).map((u) => len(u.text)), [32, 9]);
  assert.deepEqual(splitUnits(toChars(SHOT), { maxChars: 40, minChars: 8, minClauseChars: undefined }).map((u) => len(u.text)), [32, 9]);
});

test('字数少于 minChars 的单元并进前一个单元', () => {
  const text = '这是比较长的第一句话。好。这是比较长的第三句话。';
  const units = splitUnits(toChars(text));
  assert.deepEqual(texts(units), ['这是比较长的第一句话。好。', '这是比较长的第三句话。']);
  assert.equal(units[0].start, 0);
  assert.equal(units[0].end, 13 * 3); // 到"好。"的句号为止
  assert.equal(units[1].start, 13 * 3);

  // 连续几个短单元都并进前一个
  const several = splitUnits(toChars('这是比较长的第一句话。好。对。是。这是比较长的第五句话。'));
  assert.deepEqual(texts(several), ['这是比较长的第一句话。好。对。是。', '这是比较长的第五句话。']);
});

test('第一个单元太短，并进后一个单元', () => {
  const units = splitUnits(toChars('好。这是比较长的第二句话。这是比较长的第三句话。'));
  assert.deepEqual(texts(units), ['好。这是比较长的第二句话。', '这是比较长的第三句话。']);
  assert.equal(units[0].start, 0);
  assert.equal(units[0].end, 13 * 3);
});

test('整段只有一个单元时，即使很短也保留', () => {
  const units = splitUnits(toChars('好。'));
  assert.deepEqual(texts(units), ['好。']);
  assert.deepEqual([units[0].start, units[0].end], [0, 6]);
  // 没有句末标点的短段落
  assert.deepEqual(texts(splitUnits(toChars('好吧'))), ['好吧']);
});

test('首尾的全角空格被去掉，start 指向第一个非空白字，end 指向最后一个非空白字', () => {
  const text = '　　这是第一句话说完了。　这是第二句话说完了。　　';
  const units = splitUnits(toChars(text));
  assert.deepEqual(texts(units), ['这是第一句话说完了。', '这是第二句话说完了。']);
  assert.equal(units[0].start, 2 * 3); // 前面两个全角空格各 3 字节
  assert.equal(units[0].end, (2 + 10) * 3);
  assert.equal(units[1].start, (2 + 10 + 1) * 3); // 句间的一个全角空格不属于任何单元
  assert.equal(units[1].end, (2 + 10 + 1 + 10) * 3);
  // 末尾的空白不会变成单独的单元，也不会撑大最后一个单元
  assert.equal(units.length, 2);
});

test('句间的普通空格和换行、制表符同样被去掉；单元中间的空白保留', () => {
  const units = splitUnits(toChars('这是第一句话说完了。 \n\t这是第二句话 里面有空格。'));
  assert.deepEqual(texts(units), ['这是第一句话说完了。', '这是第二句话 里面有空格。']);
});

test('只有空白的单元不单独存在，并入相邻单元（minChars 为 0 时也一样）', () => {
  const chars = toChars('这是第一句话说完了。\u3000\u3000');
  const units = splitUnits(chars, { maxChars: 40, minChars: 0 });
  assert.equal(units.length, 1);
  assert.equal(units[0].text, '这是第一句话说完了。');
  assert.equal(units[0].end, 10 * 3); // 末尾的空白不撑大单元

  // 句末标点之间只隔着空白时，空白跟着后面的句号走，不会单独成为一个单元
  const mid = splitUnits(toChars('这是第一句话说完了。\u3000。这是第二句话说完了。'), { maxChars: 40, minChars: 0 });
  assert.ok(mid.every((u) => u.text.trim() !== ''));
  assert.equal(mid.map((u) => u.text).join(''), '这是第一句话说完了。。这是第二句话说完了。');
});

test('行内 offset 不连续时，start 和 end 仍取真实字的 offset', () => {
  // 第 5 个字之前有 40 字节的行内标签，第 12 个字（第二句第一个字）之前有 7 字节
  const chars = toChars('这是第一句话说完了。这是第二句话说完了。', { start: 1000, jumps: { 5: 40, 10: 7 } });
  const units = splitUnits(chars);
  assert.equal(units.length, 2);
  assert.equal(units[0].start, chars[0].o);
  assert.equal(units[0].end, chars[9].o + chars[9].l);
  assert.equal(units[1].start, chars[10].o);
  assert.equal(units[1].end, chars[19].o + chars[19].l);
  assert.equal(units[1].start - units[0].end, 7); // 第二句开头的跳变不属于任何单元
  assert.equal(units[0].end - units[0].start, 10 * 3 + 40); // 句子中间的跳变算在单元里
});

test('空白字的 offset 与正文相隔很远时，start 仍然指向第一个非空白字', () => {
  const chars = [
    { c: '　', o: 5, l: 3 },
    { c: '　', o: 8, l: 3 },
    ...toChars('这是第一句话说完了。', { start: 500 }),
    { c: '　', o: 900, l: 3 },
  ];
  const units = splitUnits(chars);
  assert.equal(units.length, 1);
  assert.equal(units[0].start, 500);
  assert.equal(units[0].end, 500 + 10 * 3);
});

test('空输入：返回空数组', () => {
  assert.deepEqual(splitUnits([]), []);
  assert.deepEqual(splitUnits(undefined), []);
  assert.deepEqual(splitUnits(null), []);
  // 只有空白的段落也没有单元
  assert.deepEqual(splitUnits(toChars('　　 \n')), []);
});

test('自定义阈值：opts 里的 maxChars 和 minChars 生效', () => {
  const chars = toChars('甲乙丙丁，戊己庚辛，壬癸子丑。');
  assert.deepEqual(texts(splitUnits(chars, { maxChars: 10, minChars: 3 })), ['甲乙丙丁，戊己庚辛，', '壬癸子丑。']);
  assert.deepEqual(texts(splitUnits(chars, { maxChars: 5, minChars: 3 })), ['甲乙丙丁，', '戊己庚辛，', '壬癸子丑。']);
  // minChars 变大，三个单元都会被并进一起
  assert.deepEqual(texts(splitUnits(chars, { maxChars: 5, minChars: 20 })), ['甲乙丙丁，戊己庚辛，壬癸子丑。']);
});

test('各单元按顺序排列，互不重叠，合起来覆盖全部非空白字', () => {
  const text =
    '　　他想了很久，觉得这件事情不能再拖下去了：必须马上做出决定，否则所有人都会受到影响，而且后果会越来越严重。' +
    '“你怎么看？”他问。“我觉得可以。”对方回答……' +
    '于是事情就这样定下来了！好。';
  const chars = toChars(text, { start: 50, jumps: { 3: 11, 40: 5 } });
  // 默认阈值，以及让长句切开再合并半句（minClauseChars）真正发生的阈值
  const optsList = [SENTENCE, { maxChars: 40, minChars: 8, minClauseChars: 20 }, { maxChars: 15, minChars: 8, minClauseChars: 10 }];
  for (const opts of optsList) {
    const units = splitUnits(chars, opts);
    assert.ok(units.length >= 3, JSON.stringify(opts));
    for (let i = 0; i < units.length; i++) {
      assert.ok(units[i].start < units[i].end);
      if (i > 0) assert.ok(units[i].start >= units[i - 1].end);
      assert.equal(units[i].text, units[i].text.trim());
    }
    const covered = units.map((u) => u.text).join('');
    assert.equal(covered.replace(/\s/g, ''), text.replace(/\s/g, ''), JSON.stringify(opts));
  }
});

// ---------- 括号里不切 ----------
//
// 规则：成对的括号里面不超过 maxChars 字时，里面的切分点不算。
//   第 1 步（按句末标点切）只管书名号《》、〈〉；
//   第 2 步（长句里按逗号、冒号切）管书名号、单书名号、圆括号（全角半角算同一种）、方头括号四种，只在这一个句子里配对。
// 下面除了第一条，都用小阈值，字数好数：maxChars 12，minChars 0，不带 minClauseChars，
// 这样第 3、5 步不会把切开的块并回去，盖掉切和不切的差别。
// 每条的期望都是按规则手算的，括号换成普通字的对照用来证明差别确实是括号造成的。

const SMALL = { maxChars: 12, minChars: 0 };

test('括号里不切：书名里有冒号、后面跟着英文原名的括号，整个书名和英文原名落在同一个单元里', () => {
  const text =
    '说来奇怪，对我影响最大的书不是哪位思想家写的，而是一位记者写的：某位作者（Some Author）的《某城日记：一位驻外记者的见闻（1934—1941）》（City Diary:The Journal of a Foreign Correspondent）。';
  // 分句按逗号、冒号切：5 字、18 字、9 字，最后一个分句 97 字（书名号里的冒号、英文括号里的冒号都不切），共 129 字，超过 maxChars 80。
  // 书名号里 25 字，三对圆括号里分别是 11、9、49 字，都不超过 80，里面受保护。
  // 贪心合并：5 + 18 + 9 = 32，再加 97 超过 80，另起一块；两块都不少于 minClauseChars（20），不再并。
  assert.equal(len(text), 129);
  const units = splitUnits(toChars(text));
  assert.deepEqual(texts(units), [
    '说来奇怪，对我影响最大的书不是哪位思想家写的，而是一位记者写的：',
    '某位作者（Some Author）的《某城日记：一位驻外记者的见闻（1934—1941）》（City Diary:The Journal of a Foreign Correspondent）。',
  ]);
  assert.deepEqual([units[0].start, units[0].end, units[1].start, units[1].end], [0, 32 * 3, 32 * 3, 129 * 3]);

  // 对照：把四个括号换成普通字，同一句按旧规则切成 56 字和 73 字，第一块停在"某城日记："，划线会断在书名中间
  const plain = splitUnits(toChars(text.replace(/[《》（）]/g, '甲')));
  assert.deepEqual(plain.map((u) => len(u.text)), [56, 73]);
  assert.ok(plain[0].text.endsWith('某城日记：'));
});

test('括号里不切：书名号、单书名号、圆括号、方头括号里的逗号和冒号不切，括号外面的照常切', () => {
  const pairs = [['《', '》'], ['〈', '〉'], ['（', '）'], ['(', ')'], ['【', '】']];
  const inner = '庚辛，壬癸：子丑'; // 8 字
  for (const [open, close] of pairs) {
    // 分句：7 字，括号那一块 1 + 8 + 1 + 1 = 11 字（里面不切），7 字。7 + 11 和 11 + 7 都超过 12，各成一块
    const text = `甲乙丙丁戊己，${open}${inner}${close}，寅卯辰巳午未。`;
    assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), ['甲乙丙丁戊己，', `${open}${inner}${close}，`, '寅卯辰巳午未。'], open);

    // 对照：括号换成普通字，里面的逗号、冒号照常切：7、4、3、4、7 字，贪心合并成 11、7、7
    const plain = `甲乙丙丁戊己，甲${inner}乙，寅卯辰巳午未。`;
    assert.deepEqual(texts(splitUnits(toChars(plain), SMALL)), ['甲乙丙丁戊己，甲庚辛，', '壬癸：子丑乙，', '寅卯辰巳午未。'], open);
  }
});

test('括号里不切：半角冒号、半角逗号也不切', () => {
  const text = '甲乙丙丁戊己,【庚辛,壬癸:子丑】,寅卯辰巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), ['甲乙丙丁戊己,', '【庚辛,壬癸:子丑】,', '寅卯辰巳午未。']);
});

test('括号里不切：圆括号全角半角可以混着配，全角开半角收、半角开全角收都算一对', () => {
  const inner = '庚辛，壬癸：子丑';
  const expected = (open, close) => ['甲乙丙丁戊己，', `${open}${inner}${close}，`, '寅卯辰巳午未。'];
  for (const [open, close] of [['（', ')'], ['(', '）']]) {
    const text = `甲乙丙丁戊己，${open}${inner}${close}，寅卯辰巳午未。`;
    assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), expected(open, close), open + close);
  }
  // 不同种类不配对：书名号开、圆括号收配不上，里面的逗号、冒号照常切（7、4、3、4、7 字，合并成 11、7、7）
  const mismatched = '甲乙丙丁戊己，《庚辛，壬癸：子丑），寅卯辰巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(mismatched), SMALL)), ['甲乙丙丁戊己，《庚辛，', '壬癸：子丑），', '寅卯辰巳午未。']);
});

test('括号里不切：嵌套的括号，里面整体受保护', () => {
  // 书名号里 12 字（庚辛 + （壬，癸） + 子丑，寅卯），刚好等于 maxChars，整体受保护，里面两个逗号都不切。
  // 分句：7 字，15 字，5 字，7 + 15、15 + 5 都超过 12，各成一块。
  const text = '甲乙丙丁戊己，《庚辛（壬，癸）子丑，寅卯》，辰巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), ['甲乙丙丁戊己，', '《庚辛（壬，癸）子丑，寅卯》，', '辰巳午未。']);
  // 对照：括号换成普通字，里面的逗号照常切，分句 7、6、5、4、5 字，贪心合并成 7、11、9
  const plain = '甲乙丙丁戊己，甲庚辛甲壬，癸乙子丑，寅卯乙，辰巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(plain), SMALL)), ['甲乙丙丁戊己，', '甲庚辛甲壬，癸乙子丑，', '寅卯乙，辰巳午未。']);
});

test('括号里不切：外层超过 maxChars、内层不超过时，只有内层里的逗号不切', () => {
  // 书名号里 22 字，超过 12，外层不保护；圆括号里 11 字（壬癸子丑寅，卯辰巳午未），内层保护。
  // 分句：7 字，4 字（《庚辛，），16 字（内层整个加"子丑，"，内层的逗号不切），5 字（寅卯辰》，），4 字。
  // 贪心合并：7 + 4 = 11；11 + 16 超过 12，另起一块；16 + 5 超过 12，另起一块；5 + 4 = 9。
  const text = '甲乙丙丁戊己，《庚辛，（壬癸子丑寅，卯辰巳午未）子丑，寅卯辰》，巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), [
    '甲乙丙丁戊己，《庚辛，',
    '（壬癸子丑寅，卯辰巳午未）子丑，',
    '寅卯辰》，巳午未。',
  ]);
});

test('括号里不切：种类交叉时按栈配对，（《A，B）》里（和）配对，《被丢掉，》被忽略', () => {
  // 圆括号里是"《庚辛，壬癸"，6 字，受保护，里面的逗号不切。
  // 分句：7 字，10 字（（《庚辛，壬癸）》，），7 字，各成一块（7 + 10、10 + 7 都超过 12）。
  // 对照：如果让《和》配对，（这一对被丢掉，逗号照样受保护，所以下面第二个用例专门看》前面的逗号。
  const text = '甲乙丙丁戊己，（《庚辛，壬癸）》，子丑寅卯辰巳。';
  assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), ['甲乙丙丁戊己，', '（《庚辛，壬癸）》，', '子丑寅卯辰巳。']);

  // 圆括号配对之后，》没有可配的开括号，被忽略；它前面的逗号在括号外面，照常切。
  // 分句：7 字，9 字（（《庚辛，壬癸），），8 字（》子丑寅卯辰巳。），各成一块。
  // 如果》错误地和《配对，这个逗号会被保护，两块并成一块（17 字），变成 2 个单元。
  const after = '甲乙丙丁戊己，（《庚辛，壬癸），》子丑寅卯辰巳。';
  assert.deepEqual(texts(splitUnits(toChars(after), SMALL)), ['甲乙丙丁戊己，', '（《庚辛，壬癸），', '》子丑寅卯辰巳。']);
});

test('括号里不切：只有开括号或只有收尾括号时不起作用，切分结果和没有括号时一样', () => {
  for (const open of ['《', '〈', '（', '(', '【']) {
    // 分句：7、4（含开括号）、3、7 字。7 + 4 = 11 合并；11 + 3 超过 12；3 + 7 = 10 合并
    const text = `甲乙丙丁戊己，${open}庚辛，壬癸，子丑寅卯辰巳。`;
    assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), [`甲乙丙丁戊己，${open}庚辛，`, '壬癸，子丑寅卯辰巳。'], open);
  }
  for (const close of ['》', '〉', '）', ')', '】']) {
    const text = `甲乙丙丁戊己，庚辛${close}，壬癸，子丑寅卯辰巳。`;
    assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), [`甲乙丙丁戊己，庚辛${close}，`, '壬癸，子丑寅卯辰巳。'], close);
  }
  // 没有括号的同一句：切法一样
  assert.deepEqual(texts(splitUnits(toChars('甲乙丙丁戊己，庚辛，壬癸，子丑寅卯辰巳。'), SMALL)), ['甲乙丙丁戊己，庚辛，', '壬癸，子丑寅卯辰巳。']);
});

test('括号里不切：括号里面超过 maxChars 字时照旧切；刚好等于 maxChars 时不切', () => {
  // 里面 15 字（庚辛壬癸子丑，寅卯辰巳午未申酉），超过 12，不保护。
  // 分句：7、8（（庚辛壬癸子丑，）、10、3 字，每一块和后一个分句相加都超过 12
  const over = '甲乙丙丁戊己，（庚辛壬癸子丑，寅卯辰巳午未申酉），子丑。';
  assert.deepEqual(texts(splitUnits(toChars(over), SMALL)), ['甲乙丙丁戊己，', '（庚辛壬癸子丑，', '寅卯辰巳午未申酉），', '子丑。']);

  // 里面刚好 12 字，保护：分句 7、15、3 字，各成一块
  const inner12 = '庚辛壬癸子丑，寅卯辰巳午';
  assert.equal(len(inner12), 12);
  assert.deepEqual(texts(splitUnits(toChars(`甲乙丙丁戊己，（${inner12}），子丑。`), SMALL)), ['甲乙丙丁戊己，', `（${inner12}），`, '子丑。']);

  // 里面 13 字，不保护：分句 7、8、8、3 字，7 + 8 超过 12，8 + 8 超过 12，8 + 3 = 11 合并
  const inner13 = inner12 + '未';
  assert.deepEqual(texts(splitUnits(toChars(`甲乙丙丁戊己，（${inner13}），子丑。`), SMALL)), ['甲乙丙丁戊己，', '（庚辛壬癸子丑，', '寅卯辰巳午未），子丑。']);

  // 字数按去掉首尾空白之后算：括号里两端各有一个空格，仍是 12 字，保护
  assert.deepEqual(texts(splitUnits(toChars(`甲乙丙丁戊己，（ ${inner12} ），子丑。`), SMALL)), ['甲乙丙丁戊己，', `（ ${inner12} ），`, '子丑。']);
});

test('括号里不切：第 2 步的括号只在一个句子里配对，开括号和收尾括号分在两个句子里时不保护', () => {
  // 第 1 步不管圆括号，在"壬癸。"后面切开：第一句 14 字（超过 12，要切），第二句 11 字。
  // 第一句里（没有配上对，逗号照常切：分句 7、4、3 字，7 + 4 = 11 合并，11 + 3 超过 12。
  // 如果把整段当作一个范围配对，（和）之间只有 8 字，会保护"庚辛，"后面的逗号，第一句就会是 7 字和 7 字两块。
  const text = '甲乙丙丁戊己，（庚辛，壬癸。子丑），寅卯辰巳午未。';
  assert.deepEqual(texts(splitUnits(toChars(text), SMALL)), ['甲乙丙丁戊己，（庚辛，', '壬癸。', '子丑），寅卯辰巳午未。']);
});

test('括号里不切：第 1 步，书名号和单书名号里的问号、句号不切开句子', () => {
  // 这里用 minChars 为 0，不靠"短单元并入前一个"区分：不切就是一个单元，切了就是两个。
  const opts = { maxChars: 80, minChars: 0 };
  for (const [open, close] of [['《', '》'], ['〈', '〉']]) {
    const text = `他读了一遍${open}为什么？一个关于选择的问题${close}之后，想法就变了。`;
    assert.deepEqual(texts(splitUnits(toChars(text), opts)), [text], open);
    assert.deepEqual(texts(splitUnits(toChars(text))), [text], open + '，默认阈值');
  }
  // 单书名号里的句号，后面跟着收尾的〉：同一个句子
  assert.deepEqual(texts(splitUnits(toChars('他读了一遍〈这件事情就这样定了。〉然后他转身走了出去。'))), ['他读了一遍〈这件事情就这样定了。〉然后他转身走了出去。']);

  // 书名号后面的句号照常切；书名号里的问号不算
  const several = '第一句话已经说完了。他读了一遍《为什么？一个关于选择的问题》。之后想法就变了。';
  assert.deepEqual(texts(splitUnits(toChars(several), opts)), ['第一句话已经说完了。', '他读了一遍《为什么？一个关于选择的问题》。', '之后想法就变了。']);
});

test('括号里不切：书名号里的句末标点不再切开句子（原来在收尾的》后面切成两个单元）', () => {
  // 原来是两个单元："他读了一遍《这件事情就这样定了。》"和"然后他转身走了出去。"。
  // 书名号里的句号受保护，不再是句末，整句是一个单元。
  const units = splitUnits(toChars('他读了一遍《这件事情就这样定了。》然后他转身走了出去。'));
  assert.deepEqual(texts(units), ['他读了一遍《这件事情就这样定了。》然后他转身走了出去。']);
  // 全句 5 + 1 + 10 + 1 + 10 = 27 字
  assert.deepEqual([units[0].start, units[0].end], [0, 27 * 3]);
});

test('括号里不切：第 1 步，书名号没配上对时里面的句末标点照旧切', () => {
  const opts = { maxChars: 80, minChars: 0 };
  // 只有开括号
  assert.deepEqual(texts(splitUnits(toChars('他读了一遍《为什么？之后想法就变了。'), opts)), ['他读了一遍《为什么？', '之后想法就变了。']);
  // 只有收尾括号：问号后面紧跟的》照旧归入前一句
  assert.deepEqual(texts(splitUnits(toChars('他读了一遍为什么？》之后想法就变了。'), opts)), ['他读了一遍为什么？》', '之后想法就变了。']);
  // 书名号和单书名号是两种，互相配不上
  assert.deepEqual(texts(splitUnits(toChars('他读了一遍〈为什么？一个问题》之后。'), opts)), ['他读了一遍〈为什么？', '一个问题》之后。']);
});

test('括号里不切：第 1 步，书名号里超过 maxChars 字时里面的句末标点照旧切；刚好等于 maxChars 时不切', () => {
  const filler76 = filler(76);
  // 里面 为什么？ + 76 字 = 80 字，等于 maxChars 80，保护，整句是一个单元（没有逗号，第 2 步切不开）
  const equal = `他读了《为什么？${filler76}》之后想法变了。`;
  assert.deepEqual(texts(splitUnits(toChars(equal))), [equal]);
  // 里面 81 字，不保护，在问号后面切开：第一句 8 字，第二句 77 + 1 + 6 = 84 字，没有逗号，保持一整块
  const over = `他读了《为什么？${filler76}甲》之后想法变了。`;
  assert.deepEqual(texts(splitUnits(toChars(over))), ['他读了《为什么？', `${filler76}甲》之后想法变了。`]);
});

test('括号里不切：第 1 步不管圆括号和方头括号，括号里的问号照旧切', () => {
  const opts = { maxChars: 80, minChars: 0 };
  for (const [open, close] of [['（', '）'], ['(', ')'], ['【', '】']]) {
    const text = `他读了一遍${open}为什么？一个关于选择的问题${close}之后，想法就变了。`;
    assert.deepEqual(texts(splitUnits(toChars(text), opts)), [`他读了一遍${open}为什么？`, `一个关于选择的问题${close}之后，想法就变了。`], open);
  }
});

test('括号里不切：一个 text 节点里有多个码点时不算括号，和判断标点的方式一致', () => {
  // 第 8 个节点是"（庚"，两个码点，不是单独的开括号，所以后面的"）"没有可配的开括号，逗号照常切。
  // 分句：7 字，4 字（（庚辛，，按码点计），6 字，5 字；7 + 4 = 11 合并；11 + 6 超过 12；6 + 5 = 11 合并。
  // 如果误把"（庚"当开括号，（和）之间的"辛，壬癸"受保护，结果会是 7、10、5 字三块。
  const chars = [...toChars('甲乙丙丁戊己，'), { c: '（庚', o: 50, l: 6 }, ...toChars('辛，壬癸）子丑，寅卯辰巳。', { start: 100 })];
  assert.deepEqual(texts(splitUnits(chars, SMALL)), ['甲乙丙丁戊己，（庚辛，', '壬癸）子丑，寅卯辰巳。']);
});

test('括号里不切：各单元仍按顺序排列，互不重叠，合起来覆盖全部非空白字', () => {
  const text =
    '　　他读了《为什么？一个关于选择的问题（Why?）》，想了很久：这件事（见第三章，第四节）不能再拖了，必须马上做出决定（否则所有人都会受到影响），而且后果会越来越严重。' +
    '“你怎么看？”他问。【注：以上为作者的回忆，不是定论。】于是事情就这样定下来了！好。';
  const chars = toChars(text, { start: 50, jumps: { 3: 11, 40: 5 } });
  const optsList = [SENTENCE, { maxChars: 40, minChars: 8, minClauseChars: 20 }, { maxChars: 15, minChars: 8, minClauseChars: 10 }, SMALL];
  for (const opts of optsList) {
    const units = splitUnits(chars, opts);
    assert.ok(units.length >= 2, JSON.stringify(opts));
    for (let i = 0; i < units.length; i++) {
      assert.ok(units[i].start < units[i].end);
      if (i > 0) assert.ok(units[i].start >= units[i - 1].end);
      assert.equal(units[i].text, units[i].text.trim());
    }
    const covered = units.map((u) => u.text).join('');
    assert.equal(covered.replace(/\s/g, ''), text.replace(/\s/g, ''), JSON.stringify(opts));
  }
});

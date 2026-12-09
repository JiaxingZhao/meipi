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

test('SENTENCE 的默认阈值', () => {
  assert.deepEqual(SENTENCE, { maxChars: 40, minChars: 8 });
});

test('按句末标点切分：。！？；!?; 都算，start 和 end 是单元里真实字的 offset', () => {
  const marks = ['。', '！', '？', '；', '!', '?', ';'];
  const sentences = marks.map((m, i) => `这是第${'一二三四五六七'[i]}句话说完了${m}`); // 每句 10 个字
  const chars = toChars(sentences.join(''), { start: 100 });
  const units = splitUnits(chars);
  assert.deepEqual(texts(units), sentences);
  units.forEach((u, i) => {
    assert.equal(u.start, 100 + i * 30);
    assert.equal(u.end, 100 + (i + 1) * 30);
  });
});

test('句末标点后紧跟的收尾符号归入前一句', () => {
  const cases = [
    ['他说：“这件事情就这样定了。”然后他转身走了出去。', ['他说：“这件事情就这样定了。”', '然后他转身走了出去。']],
    ['他说：「这件事情就这样定了。」然后他转身走了出去。', ['他说：「这件事情就这样定了。」', '然后他转身走了出去。']],
    ['他说：『这件事情就这样定了。』然后他转身走了出去。', ['他说：『这件事情就这样定了。』', '然后他转身走了出去。']],
    ['这件事情就这样定了（没有人反对。）然后他转身走了出去。', ['这件事情就这样定了（没有人反对。）', '然后他转身走了出去。']],
    ['这件事情就这样定了(没有人反对。)然后他转身走了出去。', ['这件事情就这样定了(没有人反对。)', '然后他转身走了出去。']],
    ['他读了一遍《这件事情就这样定了。》然后他转身走了出去。', ['他读了一遍《这件事情就这样定了。》', '然后他转身走了出去。']],
    ['他读了一遍【这件事情就这样定了。】然后他转身走了出去。', ['他读了一遍【这件事情就这样定了。】', '然后他转身走了出去。']],
    ['他说：‘这件事情就这样定了。’然后他转身走了出去。', ['他说：‘这件事情就这样定了。’', '然后他转身走了出去。']],
    ['他说："这件事情就这样定了。"然后他转身走了出去。', ['他说："这件事情就这样定了。"', '然后他转身走了出去。']],
    ["他说：'这件事情就这样定了。'然后他转身走了出去。", ["他说：'这件事情就这样定了。'", '然后他转身走了出去。']],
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

test('长句：在逗号、冒号处切成分句，再从左往右贪心合并，每块不超过 maxChars', () => {
  // 每个分句 13 个字（12 个字加一个逗号），最后一个分句以句号结尾
  const clause = (end) => '甲乙丙丁戊己庚辛壬癸子丑' + end;
  const text = clause('，') + clause('，') + clause('，') + clause('，') + clause('。'); // 65 字
  assert.equal(len(text), 65);
  const units = splitUnits(toChars(text));
  // 13 + 13 + 13 = 39 不超过 40，再加一个 13 就是 52，另起一块
  assert.deepEqual(units.map((u) => len(u.text)), [39, 26]);
  assert.equal(units.map((u) => u.text).join(''), text);
  assert.ok(units[0].text.endsWith('，'), '标点留在前一分句末尾');
  assert.ok(units[1].text.endsWith('。'));
  assert.ok(units.every((u) => len(u.text) <= SENTENCE.maxChars));
});

test('长句：合并的边界是刚好等于 maxChars 可以合并，多一个字就不行', () => {
  const body = (n, end) => '甲乙丙丁戊己庚辛壬癸'.repeat(5).slice(0, n - 1) + end;
  // 20 + 20 = 40，刚好等于上限，合并
  const equal = splitUnits(toChars(body(20, '，') + body(20, '，') + body(20, '。')));
  assert.deepEqual(equal.map((u) => len(u.text)), [40, 20]);
  // 20 + 21 = 41，不合并；21 + 20 = 41，也不合并
  const over = splitUnits(toChars(body(20, '，') + body(21, '，') + body(20, '。')));
  assert.deepEqual(over.map((u) => len(u.text)), [20, 21, 20]);
});

test('长句：冒号和半角逗号冒号也能切分', () => {
  const part = (end) => '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'.slice(0, 19) + end; // 20 个字
  const units = splitUnits(toChars(part(':') + part(',') + part('：') + part('。')));
  assert.deepEqual(units.map((u) => len(u.text)), [40, 40]);
  assert.ok(units[0].text.endsWith(','));
  assert.ok(units[1].text.endsWith('。'));
});

test('长句：没有任何句末标点的段落整段是一个句子，照样按逗号切', () => {
  const part = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'.slice(0, 19) + '，'; // 20 个字
  const units = splitUnits(toChars(part.repeat(4)));
  assert.deepEqual(units.map((u) => len(u.text)), [40, 40]);
});

test('长句：单个分句本身超长时就让它超长，没有逗号的长句不切', () => {
  const longClause = '甲乙丙丁戊己庚辛壬癸'.repeat(5); // 50 个字，没有任何标点
  const noPunct = splitUnits(toChars(longClause + '。'));
  assert.equal(noPunct.length, 1);
  assert.equal(len(noPunct[0].text), 51);

  // 第一个分句 50 字超长，保持完整；后面的分句各自合并
  const mixed = splitUnits(toChars(longClause + '，' + '后面是一个普通的分句，' + '最后一个分句结束了。'));
  assert.equal(len(mixed[0].text), 51);
  assert.equal(mixed.length, 2);
  assert.equal(mixed[1].text, '后面是一个普通的分句，最后一个分句结束了。');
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
  const units = splitUnits(chars);
  assert.ok(units.length >= 3);
  for (let i = 0; i < units.length; i++) {
    assert.ok(units[i].start < units[i].end);
    if (i > 0) assert.ok(units[i].start >= units[i - 1].end);
    assert.equal(units[i].text, units[i].text.trim());
  }
  const covered = units.map((u) => u.text).join('');
  assert.equal(covered.replace(/\s/g, ''), text.replace(/\s/g, ''));
});

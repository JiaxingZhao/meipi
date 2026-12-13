import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as promptModule from '../src/lib/prompt.js';
import {
  PROMPT_VERSION,
  SYSTEM_PROMPT,
  SUPPLEMENT_NOTE,
  BATCH_TAIL,
  buildBatchMessage,
  buildChecklistMessage,
  buildSectionTopMessage,
  KNOWN_TERMS_HEAD,
  SECTIONS_HEAD,
  CONTEXT_HEAD,
} from '../src/lib/prompt.js';
import { validateBatch } from '../src/lib/validate.js';
import { MARK_TYPES, MARK_TYPE_IDS } from '../src/lib/config.js';

const paragraphs = [
  { id: 'p100', kind: 'heading', text: '第一节 起点' },
  { id: 'p110', kind: 'text', text: '第一段的文字。' },
  { id: 'p200', kind: 'text', text: '第二段的文字。' },
];

test('SYSTEM_PROMPT 是固定字符串常量，包含必需的要素', () => {
  assert.equal(typeof SYSTEM_PROMPT, 'string');
  // 导出的是值而不是函数，不可能随会话变化
  assert.equal(promptModule.SYSTEM_PROMPT, SYSTEM_PROMPT);
  // 不能带有未替换的模板变量
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT));
  for (const label of ['core', 'evidence', 'example', 'filler', 'repeat', 'heading', 'exercise']) {
    assert.ok(SYSTEM_PROMPT.includes(label), label);
  }
  for (const word of ['skippable', 'summary', 'reason', 'key', 'keyPoints', 'terms', 'overview', 'checklist', 'json']) {
    assert.ok(SYSTEM_PROMPT.includes(word), word);
  }
  assert.ok(SYSTEM_PROMPT.includes('## '));
});

test('首轮消息：书名、章节、段落行、结尾', () => {
  const msg = buildBatchMessage({
    bookTitle: '示例之书',
    chapterId: 'Section13.xhtml',
    paragraphs,
    isFirstTurn: true,
    isSupplement: false,
  });
  assert.equal(
    msg,
    [
      '书名：示例之书',
      '章节：Section13.xhtml',
      '',
      '## 第一节 起点',
      '[p110] 第一段的文字。',
      '[p200] 第二段的文字。',
      BATCH_TAIL,
    ].join('\n'),
  );
});

test('后续轮消息：没有书名和章节，只有段落行和结尾', () => {
  const msg = buildBatchMessage({
    bookTitle: '示例之书',
    chapterId: 'Section13.xhtml',
    paragraphs: paragraphs.slice(1),
    isFirstTurn: false,
    isSupplement: false,
  });
  assert.equal(msg, ['[p110] 第一段的文字。', '[p200] 第二段的文字。', BATCH_TAIL].join('\n'));
  assert.ok(!msg.includes('书名'));
  assert.ok(msg.endsWith(BATCH_TAIL));
});

test('BATCH_TAIL：要求输出 json，写明四项，拿不准能不能跳过时填 false；user 消息里没有"要点清单"，不会被当成清单请求', () => {
  assert.equal(BATCH_TAIL, '请按要求输出 json，包含 paragraphs、keyPoints、terms、sectionTop 四项。拿不准一段能不能跳过时，skippable 填 false。');
  assert.ok(BATCH_TAIL.includes('json'));
  assert.ok(!BATCH_TAIL.includes('要点清单'));
});

test('补充轮消息：开头有说明，且位于段落之前', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: paragraphs.slice(1),
    isFirstTurn: false,
    isSupplement: true,
  });
  assert.ok(msg.startsWith(SUPPLEMENT_NOTE + '\n\n[p110]'));
  assert.equal(
    SUPPLEMENT_NOTE,
    '以下段落位于本章前面已发送内容之前，是补充加载的。它们是读者先读到的内容：不要因为已发送的段落讲过同样的意思，就把它们标成 repeat 或可跳过。',
  );
});

test('标题行没有 id，以 "## " 开头', () => {
  const msg = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs, isFirstTurn: false });
  const lines = msg.split('\n');
  const headingLine = lines.find((l) => l.includes('第一节 起点'));
  assert.equal(headingLine, '## 第一节 起点');
  assert.ok(!headingLine.includes('[p100]'));
  assert.ok(!msg.includes('p100'));
  // 正文行都以 [id] 开头
  assert.deepEqual(
    lines.filter((l) => l.startsWith('[')).map((l) => l.slice(0, l.indexOf(']') + 1)),
    ['[p110]', '[p200]'],
  );
});

test('段落文字里的换行被压成空格，保证一段一行', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: [{ id: 'p1', kind: 'text', text: '甲\n乙\r\n丙' }],
  });
  assert.equal(msg, '[p1] 甲 乙 丙\n' + BATCH_TAIL);
});

test('要点清单消息是固定字符串，写明最多 8 条、不收练习题和评分说明，json 示例保留', () => {
  const a = buildChecklistMessage();
  const b = buildChecklistMessage();
  assert.equal(typeof a, 'string');
  assert.equal(a, b);
  assert.ok(a.includes('json'));
  assert.ok(a.includes('要点清单'));
  assert.ok(a.includes('生成本章要点清单，最多 8 条，不收练习题和评分说明，按要求输出 json'));
  assert.ok(a.includes('{"overview":"……","checklist":[{"point":"……","paragraphIds":["p……"]}]}'));
});

test('PROMPT_VERSION 是 14（版本 14：并列条目的划线规则补上判断标准和 minor 一致，小节名单的开头加上例外）', () => {
  assert.equal(PROMPT_VERSION, 14);
});

test('SYSTEM_PROMPT 说明并列的一组条目要一起判断划线：有一条值得划就每条都划，放进同一类、minor 相同，序数词不算指代，跨批照已经发过的划', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  const rule = lines.find((l) => l.includes('并列的一组条目（定义见 skippable）'));
  assert.ok(rule, '找得到并列条目的划线规则');
  for (const word of [
    '划线要一致，判断时把整组一起看',
    '每一条里点明这一条讲什么的那句，有一条值得划，就每条都划；都不值得划时，每条都不划',
    '都划时放进同一类，是否放进 minor 也要相同',
    '几条写在同一段里时，这一段的要点句可以超过两句',
    '条目开头的"第一""其次""最后"不算指代前文的词',
    '条目里其他的句子照常按划线的标准判断',
    '这组条目有的在前面批次已经发过时，照已经发过的条目划：那一句划没划、放在哪一类、在不在 minor 里，都和它们相同',
  ]) {
    assert.ok(rule.includes(word), word);
  }
  // v0.28 的"要么都划，要么都不划"没有选择标准，"后面的条目照前面的划法"对不上补充轮，都已换掉
  assert.ok(!SYSTEM_PROMPT.includes('后面的条目照前面的划法划'));
  // 规则在 key 说明里：排在"宁少勿多"那行之后，"另外输出"之前，这样它是对"一段通常一两句"的补充；
  // 也排在"指代前文"那行之前，序数词的例外先于那条规则出现
  const iRule = lines.indexOf(rule);
  assert.ok(lines.findIndex((l) => l.startsWith('- key：')) < iRule);
  assert.ok(lines.findIndex((l) => l.includes('宁少勿多')) < iRule);
  assert.ok(iRule < lines.findIndex((l) => l.includes('划线句要单独读得懂')));
  assert.ok(iRule < lines.findIndex((l) => l.startsWith('另外输出')));
  // "并列的一组条目"只在 skippable 里定义一次，划线规则引用它
  assert.equal(SYSTEM_PROMPT.split('并列的一组条目指').length - 1, 1);
  assert.ok(!SYSTEM_PROMPT.includes('连在一起的一组条目'));
});

test('SYSTEM_PROMPT 说明长句会被切成几个编号：划线的编号必须单独读得懂，半句要么同一句一起划要么都不划；sectionTop 的重点句也一样', () => {
  const keyRule = SYSTEM_PROMPT.split('\n').find((l) => l.includes('很长的句子会被切成几个编号'));
  assert.ok(keyRule, '找得到 key 里的新规则');
  for (const word of [
    '前一个编号以分号、逗号或冒号结尾，说明它和后一个编号是同一句',
    '同一句的几个编号离开彼此读不懂时，一起划，或者都不划',
    '一起划时放进同一类',
  ]) {
    assert.ok(keyRule.includes(word), word);
  }
  // v0.13 重写后不再举"这是一条规律。"的例子，也不再写"段落里没有编号时"
  assert.ok(!SYSTEM_PROMPT.includes('"这是一条规律。"'));
  assert.ok(!SYSTEM_PROMPT.includes('段落里没有编号时'));
  // 规则在 key 说明里：排在"划线的标准"之后、"另外输出"之前
  const lines = SYSTEM_PROMPT.split('\n');
  const iRule = lines.indexOf(keyRule);
  assert.ok(lines.findIndex((l) => l.includes('划线的标准：')) < iRule);
  assert.ok(iRule < lines.findIndex((l) => l.startsWith('另外输出')));

  // 指代前文的句子：和前一句一起划，或者不划
  const refRule = lines.find((l) => l.includes('划线句要单独读得懂'));
  assert.ok(refRule, '找得到指代前文的规则');
  for (const word of ['"这""它""因此"这类指代前文的词', '离开前一句读不懂时，和前一句一起划，或者不划']) {
    assert.ok(refRule.includes(word), word);
  }
  assert.ok(lines.indexOf(refRule) < iRule);

  const topRule = SYSTEM_PROMPT.split('\n').find((l) => l.includes('重点句同样要单独读得懂'));
  assert.ok(topRule, '找得到 sectionTop 里的新规则');
  const iTop = lines.indexOf(topRule);
  assert.ok(lines.findIndex((l) => l.trim().startsWith('- sectionTop：')) < iTop);
  assert.ok(iTop < lines.findIndex((l) => l.includes('{"id":"p26931","n":1}')));

  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

test('SYSTEM_PROMPT 说明 heading：小标题会带 id 当作段落发来，列表条目和单独成段的短句不算小标题；小标题只写 id 和 label，练习题不写 skippable、reason、key，写在 exercise 后面的两行里', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  const line = lines.find((l) => l.trim().startsWith('heading：'));
  assert.ok(line, '找得到 heading 这一项');
  for (const word of [
    '小标题',
    '有些小标题会带着 id 当作段落发过来',
    '"决策树"',
    '"为什么要复盘？"',
    '列表里的条目、正文里单独成段的短句不是小标题，按正文判断',
  ]) {
    assert.ok(line.includes(word), word);
  }
  // exercise 后面紧跟两行：小标题只写 id 和 label（界面上显示原文，用不到 summary）；练习题写 id、summary、label（卡片显示 summary），
  // 其他段落的 summary、label、skippable 每段都要写
  const headingRule = lines.find((l) => l.trim().startsWith('标成 heading 的段落'));
  assert.ok(headingRule, '找得到小标题的格式');
  for (const word of ['只写 id 和 label', '{"id":"p9001","label":"heading"}', '不写 summary、skippable、reason、key']) {
    assert.ok(headingRule.includes(word), word);
  }
  const exerciseRule = lines.find((l) => l.trim().startsWith('标成 exercise 的段落'));
  assert.ok(exerciseRule, '找得到练习题的格式');
  for (const word of ['写 id、summary、label', '不写 skippable、reason、key', '其他段落的 summary、label、skippable 每段都要写']) {
    assert.ok(exerciseRule.includes(word), word);
  }
  // 旧的共用一行（skippable 填 false、reason 填空、key 给空数组、heading 的 summary 填原文）已经删掉
  for (const word of ['reason 填空字符串', 'key 里的四个数组都给空数组', 'heading 的 summary 填标题原文', '标成 heading 或 exercise 的段落：']) {
    assert.ok(!SYSTEM_PROMPT.includes(word), word);
  }
  assert.ok(!SYSTEM_PROMPT.includes('插件没认出来的小标题'), '提示词里不提"插件"，模型不需要知道分段的细节');
  // 它们排在五个原有 label 之后，仍属于 label 列表；共用的一行紧跟在 exercise 后面
  const labelLines = lines.filter((l) => /^ {2}(core|evidence|example|filler|repeat|heading|exercise)：/.test(l));
  assert.deepEqual(labelLines.map((l) => l.trim().split('：')[0]), ['core', 'evidence', 'example', 'filler', 'repeat', 'heading', 'exercise']);
  const iExercise = lines.findIndex((l) => l.trim().startsWith('exercise：'));
  assert.equal(lines.indexOf(headingRule), iExercise + 1);
  assert.equal(lines.indexOf(exerciseRule), iExercise + 2);
  // 原来的标题行说明保留
  assert.ok(SYSTEM_PROMPT.includes('标题行以"## "开头，没有 id，只作为上下文，不用输出'));
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

test('SYSTEM_PROMPT 说明句子编号和 key 字段，示例 json 里带新格式的 key，且仍然不含任何变量', () => {
  assert.ok(SYSTEM_PROMPT.includes('{1}'));
  assert.ok(SYSTEM_PROMPT.includes('{2}'));
  assert.ok(SYSTEM_PROMPT.includes('"key":{"claim":[2],"fact":[4],"minor":[4]}'));
  assert.ok(SYSTEM_PROMPT.includes('如 {"claim":[2],"fact":[4],"minor":[4]}'), 'key 说明行里的示例');
  assert.ok(SYSTEM_PROMPT.includes('只写有编号的数组，没有编号的数组不写'));
  // 版本 10：示例里没有空数组、空字符串
  assert.ok(!SYSTEM_PROMPT.includes('"method":[]'));
  assert.ok(!SYSTEM_PROMPT.includes('"claim":[]'));
  assert.ok(!SYSTEM_PROMPT.includes('"reason":""'));
  assert.ok(!SYSTEM_PROMPT.includes('"key":[1,3]'), '旧格式的示例已经删掉');
  assert.ok(!SYSTEM_PROMPT.includes('"key":{"claim":[1],"method":[3],"fact":[]}'), 'v4 格式（没有 minor）的示例已经删掉');
  assert.ok(!SYSTEM_PROMPT.includes('"top"'), 'v5 的 key 里有 top，v6 没有');
  // 比例改由插件控制，提示词里不再写全章划线占多少；选择性的要求保留
  assert.ok(!SYSTEM_PROMPT.includes('五分之一'));
  assert.ok(!/全章划线/.test(SYSTEM_PROMPT));
  assert.ok(SYSTEM_PROMPT.includes('宁少勿多'));
  assert.ok(SYSTEM_PROMPT.includes('铺垫、过渡、例子的经过、重复的话不划'));
  assert.ok(SYSTEM_PROMPT.includes('要点句一段通常一两句，宁少勿多'));
  assert.ok(SYSTEM_PROMPT.includes('没有值得划的句子就不写 key'));
  assert.ok(SYSTEM_PROMPT.includes('skippable 为 true 的段落不划，也不写 key'));
  assert.ok(!SYSTEM_PROMPT.includes('没有值得划的句子就都给空数组'));
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT));
});

test('SYSTEM_PROMPT 逐一说明三类划线句的含义，并要求同一个编号只出现在一类里', () => {
  for (const id of MARK_TYPE_IDS) {
    // 每一类都有一行说明：类型 id、冒号、中文名
    assert.ok(SYSTEM_PROMPT.includes(`${id}：${MARK_TYPES[id].name}，`), id);
  }
  for (const word of ['主张、判断、结论', '照着做的做法、步骤、规则、原则', '数据、研究结果、案例里的关键事实']) {
    assert.ok(SYSTEM_PROMPT.includes(word), word);
  }
  assert.ok(SYSTEM_PROMPT.includes('同一个编号只能出现在一类里'));
  assert.ok(SYSTEM_PROMPT.includes('不按段落的 label'));
  assert.ok(SYSTEM_PROMPT.includes('没有的类不写，一句都不划时不写 key'));
  assert.ok(!SYSTEM_PROMPT.includes('三类都给空数组'));
  assert.ok(!SYSTEM_PROMPT.includes('没有的类给空数组'));
});

test('SYSTEM_PROMPT 里的示例 json 是合法 json：三段（core、可跳过的 repeat、小标题），空字段都不写，summary 在 label 前，末尾有 sectionTop，且能通过 validateBatch', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('{"paragraphs"'));
  assert.ok(line, '找得到示例行');
  const example = JSON.parse(line);
  assert.equal(example.paragraphs.length, 3);
  // 不可跳过的段落：不写 reason；key 只写有编号的类
  assert.deepEqual(example.paragraphs[0], {
    id: 'p8426',
    summary: '……',
    label: 'core',
    skippable: false,
    key: { claim: [2], fact: [4], minor: [4] },
  });
  assert.deepEqual(Object.keys(example.paragraphs[0]), ['id', 'summary', 'label', 'skippable', 'key']);
  // 可跳过的段落：写 reason，不写 key
  assert.deepEqual(example.paragraphs[1], { id: 'p8610', summary: '……', label: 'repeat', skippable: true, reason: '重复 p8426 的观点' });
  assert.deepEqual(Object.keys(example.paragraphs[1]), ['id', 'summary', 'label', 'skippable', 'reason']);
  // 小标题：只有 id 和 label
  assert.deepEqual(example.paragraphs[2], { id: 'p8700', label: 'heading' });
  assert.deepEqual(example.sectionTop, []);
  assert.deepEqual(Object.keys(example), ['paragraphs', 'keyPoints', 'terms', 'sectionTop']);
  const r = validateBatch(example, ['p8426', 'p8610', 'p8700'], { p8426: 4, p8610: 2, p8700: 1 });
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.extra, []);
  assert.deepEqual(r.results.p8426, {
    label: 'core',
    skippable: false,
    summary: '……',
    reason: '',
    marks: [
      { n: 2, type: 'claim', level: 2 },
      { n: 4, type: 'fact', level: 1 },
    ],
  });
  assert.deepEqual(r.results.p8610, { label: 'repeat', skippable: true, summary: '……', reason: '重复 p8426 的观点', marks: [] });
  assert.deepEqual(r.results.p8700, { label: 'heading', skippable: false, summary: '', reason: '', marks: [] });
});

test('SYSTEM_PROMPT 说明划线句分要点句和次要句：次要句放进 minor，minor 的编号必须同时在类型里，没有次要句时不写 minor；key 里没有 top', () => {
  for (const word of [
    '划线句分两种：这一段的要点句，和次要句',
    '次要句有用但可划可不划，把它的编号再放进 minor',
    'minor 里的编号必须同时出现在 claim、method、fact 之一里',
    '没有次要句时不写 minor',
    '划线的标准：只读要点句就能知道这一段说了什么',
  ]) {
    assert.ok(SYSTEM_PROMPT.includes(word), word);
  }
  for (const word of ['重要度分两级', '默认（2 级）', 'minor（1 级）', '不在 minor 里的划线句就是 2 级']) {
    assert.ok(!SYSTEM_PROMPT.includes(word), `v0.13 重写后已删掉：${word}`);
  }
  for (const word of ['top（3 级）', 'top 和 minor', '不在 top 也不在 minor', '重要度分三级', '五个句子编号数组']) {
    assert.ok(!SYSTEM_PROMPT.includes(word), `v5 的说明已经删掉：${word}`);
  }
});

test('SYSTEM_PROMPT 说明 sectionTop：给列出的小节挑重点句，整节比较着选，每节通常 1 句最多 2 句，没有明确核心的不给，格式带 id 和 n', () => {
  for (const word of [
    '- sectionTop：',
    '已经结束的小节',
    '没有列出小节时给空数组',
    '给核心概念下定义',
    '全节的结论、主旨',
    '读者只记住这一句就抓住了这一节',
    '把整节的段落放在一起比较着选，不要每段各挑一句',
    '每节通常 1 句，最多 2 句',
    '可以出自本节的不同段落，包括本节在前面批次发过的段落',
    '优先从本节已经划线的句子里选',
    '没有明确核心的小节不给',
    '小节名单每行是一个小节：小标题，后面是这一节全部段落的 id',
    '可跳过的段落、小标题、练习题里不选。整节都是练习题的小节不给',
    '{"id":"p26931","n":1}',
    'n 是那一段里的句子编号',
    '如果用户只要求给出小节重点，改为只输出 json：{"sectionTop":[',
  ]) {
    assert.ok(SYSTEM_PROMPT.includes(word), word);
  }
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

const unitsA = [
  { start: 0, end: 12, text: '第一句。' },
  { start: 12, end: 24, text: '第二句。' },
  { start: 24, end: 36, text: '第三句。' },
];

test('段落行：每个单元前加花括号编号，从 1 开始，单元之间没有空白', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: [
      { id: 'p0', kind: 'text', text: '\u3000\u3000第一句。 第二句。\u3000第三句。', units: unitsA },
      { id: 'p36', kind: 'text', text: '独句。', units: [{ start: 36, end: 45, text: '独句。' }] },
    ],
  });
  assert.equal(msg, '[p0] {1}第一句。{2}第二句。{3}第三句。\n[p36] {1}独句。\n' + BATCH_TAIL);
});

test('首轮消息里的段落行也带编号，标题行不变', () => {
  const msg = buildBatchMessage({
    bookTitle: '示例之书',
    chapterId: 'Section13.xhtml',
    isFirstTurn: true,
    paragraphs: [
      { id: 'p100', kind: 'heading', text: '第一节 起点', units: [] },
      { id: 'p110', kind: 'text', text: '第一句。第二句。', units: unitsA.slice(0, 2) },
    ],
  });
  assert.equal(
    msg,
    ['书名：示例之书', '章节：Section13.xhtml', '', '## 第一节 起点', '[p110] {1}第一句。{2}第二句。', BATCH_TAIL].join('\n'),
  );
});

test('units 为空数组或缺失的正文段落按旧格式输出，且可以和带编号的段落混在一批里', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: [
      { id: 'p1', kind: 'text', text: '没有单元。', units: [] },
      { id: 'p2', kind: 'text', text: '带单元。', units: [{ start: 0, end: 12, text: '带单元。' }] },
      { id: 'p3', kind: 'text', text: '没有 units 字段。' },
    ],
  });
  assert.equal(msg, ['[p1] 没有单元。', '[p2] {1}带单元。', '[p3] 没有 units 字段。', BATCH_TAIL].join('\n'));
});

test('单元文字里的换行也被压成空格，保证一段一行', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: [{ id: 'p1', kind: 'text', text: '', units: [{ start: 0, end: 9, text: '甲\n乙。' }] }],
  });
  assert.equal(msg, '[p1] {1}甲 乙。\n' + BATCH_TAIL);
});

test('SYSTEM_PROMPT 的示例 json：keyPoints 是 { point, ids } 对象数组，能通过 validateBatch', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('{"paragraphs"'));
  const example = JSON.parse(line);
  assert.deepEqual(example.keyPoints, [{ point: '……', ids: ['p8426'] }]);
  const r = validateBatch(example, ['p8426', 'p8610', 'p8700'], { p8426: 3, p8610: 1, p8700: 1 });
  assert.deepEqual(r.keyPoints, [{ point: '……', ids: ['p8426'] }]);
  assert.ok(SYSTEM_PROMPT.includes('只能是本批发送的 id'));
  assert.ok(SYSTEM_PROMPT.includes('已解释过的术语'));
  assert.ok(!SYSTEM_PROMPT.includes('"keyPoints":["……"]'), '旧格式的示例已经删掉');
});

test('knownTerms 为空、缺失时，消息和原来逐字相同', () => {
  const args = { bookTitle: '示例之书', chapterId: 'Section13.xhtml', paragraphs, isFirstTurn: true };
  const plain = buildBatchMessage(args);
  assert.equal(buildBatchMessage({ ...args, knownTerms: [] }), plain);
  assert.equal(buildBatchMessage({ ...args, knownTerms: undefined }), plain);
  assert.equal(buildBatchMessage({ ...args, knownTerms: ['', '  '] }), plain);
  assert.ok(!plain.includes(KNOWN_TERMS_HEAD));
});

test('knownTerms 不为空时，名单行在段落之后、结尾句之前', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: paragraphs.slice(1),
    knownTerms: ['贝叶斯定理（Bayes theorem）', 'GDP', '边际效用'],
  });
  assert.equal(
    msg,
    [
      '[p110] 第一段的文字。',
      '[p200] 第二段的文字。',
      '以下术语前面已经解释过，这一批不要再放进 terms：贝叶斯定理（Bayes theorem）、GDP、边际效用',
      BATCH_TAIL,
    ].join('\n'),
  );
  // 名单行不会被当成段落行
  assert.deepEqual(
    msg.split('\n').filter((l) => l.startsWith('[')).length,
    2,
  );
  // 补充轮：说明在最前面，名单仍然在结尾句之前
  const sup = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs: paragraphs.slice(1), isSupplement: true, knownTerms: ['甲'] });
  assert.ok(sup.startsWith(SUPPLEMENT_NOTE));
  assert.ok(sup.endsWith(`${KNOWN_TERMS_HEAD}甲\n${BATCH_TAIL}`));
  // 术语名里的换行被压成空格，不会破坏一行一个名单
  const nl = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs: paragraphs.slice(1), knownTerms: ['甲\n乙'] });
  assert.ok(nl.includes('：甲 乙\n'));
});

test('SYSTEM_PROMPT 说明 keyPoints 的标准：书里的观点、结论、方法和关键事实；练习题、使用说明、前面批次已给过的不是要点；没有就给空数组，不要凑数', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  const i = lines.findIndex((l) => l.startsWith('- keyPoints：'));
  assert.ok(i >= 0);
  for (const word of ['指书里讲的观点、结论、方法和关键事实，是读者读完应该记住的内容', '每条不超过 40 个字', '至少一个，只能是本批发送的 id']) {
    assert.ok(lines[i].includes(word), word);
  }
  assert.ok(lines[i + 1].includes('下面这些不是要点，不要输出：练习题的题目、答案和评分说明；怎么用这本书、怎么做练习的说明；前面批次已经给过的要点'));
  assert.ok(lines[i + 2].includes('这一批没有要点就给空数组，不要凑数'));
});

test('SYSTEM_PROMPT 说明 exercise：思考题、测试题、自测题，题干、选项、答案、解析和评分说明都标 exercise，短选项也是，作者自问自答的设问不是', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.trim().startsWith('exercise：'));
  assert.ok(line, '找得到 exercise 这一项');
  for (const word of [
    '练习题，包括思考题、测试题、自测题',
    '题干、每个选项、答案、解析，以及练习后面的评分说明，都标 exercise',
    '选项单独成段、只有几个字时（如"2.A和B"）也标 exercise',
    '正文里作者自问自答的设问、用来讲解的例题（如"例 1……解：……"）不是练习题，按正文判断',
  ]) {
    assert.ok(line.includes(word), word);
  }
});

test('SYSTEM_PROMPT 说明 skippable 的标准：读者不读不会少知道什么才填 true，讲解和例子、后文要用的内容填 false，拿不准填 false', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  const i = lines.findIndex((l) => l.startsWith('- skippable：'));
  assert.ok(i >= 0);
  assert.ok(lines[i].includes('读者不读这一段，不会少知道什么，也不影响看懂后面的内容，填 true；否则填 false。拿不准时填 false。'));
  // 两条通用规则放在两张清单前面，免得和"可以填 true"的清单项同一缩进、被读成可以填 true 的两类
  assert.ok(lines[i + 1].startsWith('  并列的一组条目要一起判断，skippable 保持一致'));
  assert.equal(lines[i + 2], '  下面的段落填 false：');
  const block = lines.slice(i, lines.findIndex((l) => l.startsWith('- reason：'))).join('\n');
  for (const word of [
    '下面的段落填 false：',
    'core、heading、exercise。',
    '第一次讲解一个概念或做法的段落，包括用来讲解它的例子和计算过程',
    '前文说了"下面讲解""举例说明""先介绍一下"，后面跟着的讲解和例子都算，不管有几段',
    '后文要用到的定义、前提、数据',
    '下面的段落可以填 true：',
    'repeat 和 filler。',
    'evidence 和 example：它支撑的论点在前文已经讲清楚',
    '并列的一组条目要一起判断，skippable 保持一致，不要只跳过其中几条：有一条不能跳过，整组都填 false，前面批次已经发过的条目也算',
    // v0.29 起"并列的一组条目"只在这里定义一次，key 里的划线规则引用它
    '并列的一组条目指作者逐条列出的几个观点、原因、问题、做法或步骤，比如列表的各项，或者"第一……第二……第三……"这样逐条讲的内容，可以都写在一段里，也可以每条占一段',
    '拿不准时填 false。',
  ]) {
    assert.ok(block.includes(word), word);
  }
  // 旧的"filler 和 repeat 通常是 true"已经删掉
  assert.ok(!SYSTEM_PROMPT.includes('filler 和 repeat 通常是 true'));
  // filler 的定义不再把铺垫算进去，交代后文要用到的背景和前提的段落不算 filler
  assert.ok(SYSTEM_PROMPT.includes('交代后文要用到的背景和前提的段落不算 filler'));
  assert.ok(!SYSTEM_PROMPT.includes('承上启下、铺垫、感慨'));
});

test('SYSTEM_PROMPT 的开头说明读者会跳过可跳过的段落；字段说明里 summary 排在 label 之前；"判断时要结合本章前面已经发过的段落"只出现一次，在"用户会分批发送"那一行之后', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  assert.ok(lines[0].startsWith('你是读书助理，帮读者判断书中每个段落的作用，并挑出值得划线的句子。读者会直接跳过你标成可跳过的段落'));
  assert.ok(lines[0].includes('只有跳过之后不会少知道什么的段落才能标成可跳过'));
  assert.ok(lines[0].includes('读者只读划线的句子也应该不漏掉要点'));
  assert.equal(SYSTEM_PROMPT.split('判断时要结合本章前面已经发过的段落。').length, 2);
  const iBatch = lines.findIndex((l) => l.startsWith('用户会分批发送'));
  // 同一行接着写后文参考的说明（v0.15）
  assert.ok(lines[iBatch + 1].startsWith('判断时要结合本章前面已经发过的段落。'));
  const order = ['- summary：', '- label：', '- skippable：', '- reason：', '- key：'].map((h) => lines.findIndex((l) => l.startsWith(h)));
  assert.ok(order.every((n) => n >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order, '字段说明的顺序是 summary、label、skippable、reason、key');
  assert.ok(order[0] > iBatch + 1);
  // 提示词里仍要出现 json 字样和输出格式示例
  assert.ok(SYSTEM_PROMPT.includes('输出必须是 json'));
  // 要点清单那一行：写明什么算要点，不收练习题和评分说明，最多 8 条，示例保留。
  // 不写"标准和 keyPoints 一样"：keyPoints 排除"前面批次已经给过的要点"、ids 限本批，清单这一轮照搬会只剩很少几条。
  const iList = lines.findIndex((l) => l.startsWith('如果用户要求生成本章要点清单'));
  assert.equal(
    lines[iList],
    '如果用户要求生成本章要点清单，改为输出 json。清单里的要点指本章讲的观点、结论、方法和关键事实，不收练习题和评分说明，最多 8 条：',
  );
  assert.ok(!lines[iList].includes('keyPoints'));
  assert.ok(lines[iList + 1].startsWith('{"overview"'));
  // reason 说明读者已经从哪里知道了这些内容
  assert.ok(SYSTEM_PROMPT.includes('说明读者已经从哪一段知道了这些内容，或者为什么去掉不影响理解'));
  assert.ok(SYSTEM_PROMPT.includes('"p8426 已讲清楚，这里再举一例"'));
});

test('SYSTEM_PROMPT 里没有已解释术语的名单，名单只在 user 消息里', () => {
  assert.ok(!SYSTEM_PROMPT.includes(KNOWN_TERMS_HEAD));
  assert.ok(!SYSTEM_PROMPT.includes('已经解释过，这一批'));
  const withTerms = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs, knownTerms: ['甲'] });
  assert.ok(withTerms.includes(KNOWN_TERMS_HEAD));
});

// ---------- 小节名单（sections）和单独的小节重点请求 ----------

const sectionsArg = [
  { heading: '第一节 起点', ids: ['p26673', 'p26931', 'p27689'] },
  { heading: null, ids: ['p27700', 'p28100'] },
];

test('buildBatchMessage：不传 sections、传空数组或没有有效小节时，消息逐字不变', () => {
  const args = { bookTitle: '示例之书', chapterId: 'Section13.xhtml', paragraphs, isFirstTurn: true, knownTerms: ['甲'] };
  const plain = buildBatchMessage(args);
  assert.equal(buildBatchMessage({ ...args, sections: [] }), plain);
  assert.equal(buildBatchMessage({ ...args, sections: undefined }), plain);
  assert.equal(buildBatchMessage({ ...args, sections: null }), plain);
  assert.equal(buildBatchMessage({ ...args, sections: [{ heading: 'x', ids: [] }, null, { heading: 'y' }] }), plain);
  assert.ok(!plain.includes(SECTIONS_HEAD));
});

test('buildBatchMessage：小节名单在段落之后、结尾句之前，每节一行，没有小标题时写（没有小标题）', () => {
  const msg = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs: paragraphs.slice(1), sections: sectionsArg });
  assert.equal(
    msg,
    [
      '[p110] 第一段的文字。',
      '[p200] 第二段的文字。',
      '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句，没有明确核心的小节不给。每行是一个小节的小标题和它的全部段落 id：',
      '- 「第一节 起点」：p26673、p26931、p27689',
      '- （没有小标题）：p27700、p28100',
      BATCH_TAIL,
    ].join('\n'),
  );
  assert.equal(SECTIONS_HEAD, '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句，没有明确核心的小节不给。每行是一个小节的小标题和它的全部段落 id：');
  // 名单列出这一节的全部段落 id，不是首尾两个
  assert.ok(!msg.includes(' 到 '));
  // 名单行不会被当成段落行
  assert.equal(msg.split('\n').filter((l) => l.startsWith('[')).length, 2);
});

test('buildBatchMessage：小节名单在已解释术语那一行之前；补充轮的说明仍在最前面；标题里的换行被压成空格', () => {
  const msg = buildBatchMessage({
    bookTitle: 'x',
    chapterId: 'c',
    paragraphs: paragraphs.slice(1),
    isSupplement: true,
    knownTerms: ['甲'],
    sections: [{ heading: '上\n下', ids: ['p1'] }],
  });
  assert.ok(msg.startsWith(SUPPLEMENT_NOTE));
  assert.ok(msg.endsWith(`${SECTIONS_HEAD}\n- 「上 下」：p1\n${KNOWN_TERMS_HEAD}甲\n${BATCH_TAIL}`));
});

test('buildSectionTopMessage：同样的小节名单加一句要求；含 json，行首没有 [p…]，没有"要点清单"', () => {
  const msg = buildSectionTopMessage(sectionsArg);
  assert.equal(
    msg,
    [
      SECTIONS_HEAD,
      '- 「第一节 起点」：p26673、p26931、p27689',
      '- （没有小标题）：p27700、p28100',
      '请只输出 json：{"sectionTop":[{"id":"p……","n":1}]}',
    ].join('\n'),
  );
  assert.ok(msg.includes('json'));
  assert.ok(!/^\[p/m.test(msg));
  assert.ok(!msg.includes('要点清单'));
  assert.ok(!msg.includes('书名'));
});

// ---------- 后文参考（v0.15） ----------

const contextArg = [
  { kind: 'heading', text: '第二节 后面' },
  { kind: 'text', text: '后面的第一段。' },
  { kind: 'text', text: '后面的\n第二段。' },
];

test('SYSTEM_PROMPT 说明批次消息里的后文参考：在"判断时要结合本章前面已经发过的段落。"同一行接着写，没有段落 id、不输出结果、keyPoints 只写本批；仍是固定常量', () => {
  const lines = SYSTEM_PROMPT.split('\n');
  const line = lines.find((l) => l.startsWith('判断时要结合本章前面已经发过的段落。'));
  assert.ok(line, '找得到这一行');
  for (const word of [
    '批次消息里如果有"后文（只供参考……）"一段',
    '紧接在这一批后面、下一次才分析的内容，没有段落 id',
    '只用它判断这一批段落的作用（比如一段话是不是在引出后面的例子）',
    '不要给它输出结果',
    'keyPoints 也只写这一批段落里的内容',
    // 后文会留在对话历史里，下一批作为正文再发时不能被当成"前文已经说过"
    '后文里的段落下一次会带着 id 作为正文发来，那时照常判断，不能因为在后文里见过就标成 repeat 或可跳过',
  ]) {
    assert.ok(line.includes(word), word);
  }
  // 提示词里引用的开头和 user 消息里实际的开头对得上；完整的开头只在 user 消息里
  assert.ok(CONTEXT_HEAD.startsWith('后文（只供参考'));
  assert.ok(!SYSTEM_PROMPT.includes(CONTEXT_HEAD));
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

test('CONTEXT_HEAD 的文字', () => {
  assert.equal(CONTEXT_HEAD, '后文（只供参考，下一次再分析，这一次不要输出）：');
});

test('buildBatchMessage：不传 context、传空数组、null，或没有有效的项时，消息逐字不变', () => {
  const args = { bookTitle: '示例之书', chapterId: 'Section13.xhtml', paragraphs, isFirstTurn: true, knownTerms: ['甲'], sections: sectionsArg };
  const plain = buildBatchMessage(args);
  assert.equal(buildBatchMessage({ ...args, context: [] }), plain);
  assert.equal(buildBatchMessage({ ...args, context: undefined }), plain);
  assert.equal(buildBatchMessage({ ...args, context: null }), plain);
  assert.equal(buildBatchMessage({ ...args, context: [null, { kind: 'text' }, { kind: 'text', text: 5 }, { kind: 'text', text: '  ' }, { kind: 'heading', text: '' }] }), plain);
  assert.ok(!plain.includes(CONTEXT_HEAD));
});

test('buildBatchMessage：后文在段落之后、小节名单之前，标题写成 "## 标题"，正文直接写文字，没有 id 和花括号编号', () => {
  const msg = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs: paragraphs.slice(1), context: contextArg });
  assert.equal(
    msg,
    [
      '[p110] 第一段的文字。',
      '[p200] 第二段的文字。',
      CONTEXT_HEAD,
      '## 第二节 后面',
      '后面的第一段。',
      '后面的 第二段。', // 文字里的换行压成空格
      BATCH_TAIL,
    ].join('\n'),
  );
  // 后文的行不会被当成段落行，也不含清单请求的标记
  assert.equal(msg.split('\n').filter((l) => l.startsWith('[')).length, 2);
  assert.ok(!msg.includes('要点清单'));
  assert.ok(!/\{\d+\}/.test(msg.split(CONTEXT_HEAD)[1]));
});

test('buildBatchMessage：后文排在小节名单和已解释术语的前面；补充轮的说明和首轮的书名仍在最前面', () => {
  const msg = buildBatchMessage({
    bookTitle: '示例之书',
    chapterId: 'c',
    paragraphs: paragraphs.slice(1),
    isFirstTurn: true,
    isSupplement: true,
    knownTerms: ['甲'],
    sections: [{ heading: '起点', ids: ['p110'] }],
    context: [{ kind: 'text', text: '后文一段' }],
  });
  assert.ok(msg.startsWith('书名：示例之书\n章节：c\n\n' + SUPPLEMENT_NOTE + '\n\n[p110]'));
  assert.ok(msg.endsWith(`\n${CONTEXT_HEAD}\n后文一段\n${SECTIONS_HEAD}\n- 「起点」：p110\n${KNOWN_TERMS_HEAD}甲\n${BATCH_TAIL}`));
});

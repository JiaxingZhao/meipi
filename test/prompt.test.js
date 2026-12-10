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
  buildMergeMessage,
  buildSectionTopMessage,
  MERGE_PROMPT,
  KNOWN_TERMS_HEAD,
  SECTIONS_HEAD,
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
  for (const label of ['core', 'evidence', 'example', 'filler', 'repeat', 'heading']) {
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
  assert.ok(msg.endsWith('请按要求输出 json。'));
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
  assert.equal(SUPPLEMENT_NOTE, '以下段落位于本章前面已发送内容之前，是补充加载的。');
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

test('要点清单消息是固定字符串', () => {
  const a = buildChecklistMessage();
  const b = buildChecklistMessage();
  assert.equal(typeof a, 'string');
  assert.equal(a, b);
  assert.ok(a.includes('json'));
  assert.ok(a.includes('要点清单'));
});

test('PROMPT_VERSION 是 8', () => {
  assert.equal(PROMPT_VERSION, 8);
});

test('SYSTEM_PROMPT 说明长句会被切成几个编号：划线的编号必须单独读得懂，半句要么同一句一起划要么都不划；sectionTop 的重点句也一样', () => {
  const keyRule = SYSTEM_PROMPT.split('\n').find((l) => l.includes('很长的句子会被切成几个编号'));
  assert.ok(keyRule, '找得到 key 里的新规则');
  for (const word of [
    '每个划线的编号必须单独读得懂',
    '如果一个编号只是半句',
    '离开同一句里的其他编号就读不懂',
    '"这是一条规律。"',
    '就把同一句的这几个编号一起划，或者都不划',
    '前一个编号以逗号或冒号结尾',
  ]) {
    assert.ok(keyRule.includes(word), word);
  }
  // 新规则在 key 说明里：排在"划线的标准"之后、"另外输出"之前
  const lines = SYSTEM_PROMPT.split('\n');
  const iRule = lines.indexOf(keyRule);
  assert.ok(lines.findIndex((l) => l.includes('划线的标准是')) < iRule);
  assert.ok(iRule < lines.findIndex((l) => l.startsWith('另外输出')));

  const topRule = SYSTEM_PROMPT.split('\n').find((l) => l.includes('重点句同样要单独读得懂'));
  assert.ok(topRule, '找得到 sectionTop 里的新规则');
  const iTop = lines.indexOf(topRule);
  assert.ok(lines.findIndex((l) => l.trim().startsWith('- sectionTop：')) < iTop);
  assert.ok(iTop < lines.findIndex((l) => l.includes('{"id":"p26931","n":1}')));

  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

test('SYSTEM_PROMPT 说明 heading：插件没认出来的小标题带 id 发来，标 heading 时 skippable 填 false、summary 填原文、reason 和 key 都留空，列表条目不算小标题', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.trim().startsWith('heading：'));
  assert.ok(line, '找得到 heading 这一项');
  for (const word of [
    '小标题',
    '插件没认出来的小标题会带着 id 当作段落发过来',
    '"决策树"',
    '"为什么要复盘？"',
    'skippable 填 false',
    'summary 填标题原文',
    'reason 填空字符串',
    'key 里的四个数组都给空数组',
    '列表里的条目、正文里单独成段的短句不是小标题，按正文判断',
  ]) {
    assert.ok(line.includes(word), word);
  }
  // 它排在五个原有 label 之后，仍属于 label 列表
  const labelLines = SYSTEM_PROMPT.split('\n').filter((l) => /^ {2}(core|evidence|example|filler|repeat|heading)：/.test(l));
  assert.deepEqual(labelLines.map((l) => l.trim().split('：')[0]), ['core', 'evidence', 'example', 'filler', 'repeat', 'heading']);
  // 原来的标题行说明保留
  assert.ok(SYSTEM_PROMPT.includes('标题行以"## "开头，没有 id，只作为上下文，不用输出'));
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(SYSTEM_PROMPT), '仍然是固定常量，不含变量');
});

test('SYSTEM_PROMPT 说明句子编号和 key 字段，示例 json 里带新格式的 key，且仍然不含任何变量', () => {
  assert.ok(SYSTEM_PROMPT.includes('{1}'));
  assert.ok(SYSTEM_PROMPT.includes('{2}'));
  assert.ok(SYSTEM_PROMPT.includes('"key":{"claim":[1,4],"method":[3],"fact":[],"minor":[3]}'));
  assert.ok(!SYSTEM_PROMPT.includes('"key":[1,3]'), '旧格式的示例已经删掉');
  assert.ok(!SYSTEM_PROMPT.includes('"key":{"claim":[1],"method":[3],"fact":[]}'), 'v4 格式（没有 minor）的示例已经删掉');
  assert.ok(!SYSTEM_PROMPT.includes('"top"'), 'v5 的 key 里有 top，v6 没有');
  // 比例改由插件控制，提示词里不再写全章划线占多少；选择性的要求保留
  assert.ok(!SYSTEM_PROMPT.includes('五分之一'));
  assert.ok(!/全章划线/.test(SYSTEM_PROMPT));
  assert.ok(SYSTEM_PROMPT.includes('宁少勿多'));
  assert.ok(SYSTEM_PROMPT.includes('铺垫、过渡、例子的经过、重复的话不划'));
  assert.ok(SYSTEM_PROMPT.includes('一段通常只划一两句'));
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
  assert.ok(SYSTEM_PROMPT.includes('三类都给空数组'));
});

test('SYSTEM_PROMPT 里的示例 json 是合法 json，key 是带 minor 的对象，末尾有 sectionTop，且能通过 validateBatch', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('{"paragraphs"'));
  assert.ok(line, '找得到示例行');
  const example = JSON.parse(line);
  assert.deepEqual(example.paragraphs[0].key, { claim: [1, 4], method: [3], fact: [], minor: [3] });
  assert.deepEqual(example.sectionTop, []);
  assert.deepEqual(Object.keys(example), ['paragraphs', 'keyPoints', 'terms', 'sectionTop']);
  const r = validateBatch(example, ['p8426'], { p8426: 4 });
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p8426.marks, [
    { n: 1, type: 'claim', level: 2 },
    { n: 3, type: 'method', level: 1 },
    { n: 4, type: 'claim', level: 2 },
  ]);
});

test('SYSTEM_PROMPT 说明两级重要度：默认是 2 级，minor 是 1 级，minor 的编号必须同时在类型里；key 里没有 top', () => {
  for (const word of [
    '重要度分两级',
    '默认（2 级）',
    '不在 minor 里的划线句就是 2 级',
    'minor（1 级）',
    '可划可不划',
    'minor 里的编号必须同时出现在 claim、method、fact 之一里',
  ]) {
    assert.ok(SYSTEM_PROMPT.includes(word), word);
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
  const r = validateBatch(example, ['p8426'], { p8426: 3 });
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

test('SYSTEM_PROMPT 里没有已解释术语的名单，名单只在 user 消息里', () => {
  assert.ok(!SYSTEM_PROMPT.includes(KNOWN_TERMS_HEAD));
  assert.ok(!SYSTEM_PROMPT.includes('已经解释过，这一批'));
  const withTerms = buildBatchMessage({ bookTitle: 'x', chapterId: 'c', paragraphs, knownTerms: ['甲'] });
  assert.ok(withTerms.includes(KNOWN_TERMS_HEAD));
});

test('MERGE_PROMPT 是固定常量，不含变量，明确要求 json 并给出示例', () => {
  assert.equal(typeof MERGE_PROMPT, 'string');
  assert.equal(promptModule.MERGE_PROMPT, MERGE_PROMPT);
  assert.ok(!/\$\{|\{\{|<[a-z_]+>/i.test(MERGE_PROMPT));
  // json 输出模式要求提示词里出现 json 这个词
  assert.ok(MERGE_PROMPT.includes('输出 json'));
  const line = MERGE_PROMPT.split('\n').find((l) => l.startsWith('{"points"'));
  assert.ok(line, '找得到示例行');
  assert.deepEqual(JSON.parse(line), { points: [{ point: '……', ids: ['p8426'] }] });
  assert.ok(MERGE_PROMPT.includes('最多 5 条'));
  assert.ok(MERGE_PROMPT.includes('不超过 40 个字'));
  assert.ok(MERGE_PROMPT.includes('只能取自用户给出的 id'));
});

test('buildMergeMessage：上次整理的结果和新记下的要点各一段，每条一行，id 放在括号里', () => {
  const msg = buildMergeMessage({
    previous: [{ point: '旧一', ids: ['p10', 'p20'] }, { point: '旧二', ids: [] }],
    added: [{ point: '新一', ids: ['p300'] }, { point: '新二\n换行', ids: ['p400', 'p500'] }],
  });
  assert.equal(
    msg,
    [
      '上次整理的结果：',
      '1. 旧一（p10、p20）',
      '2. 旧二（）',
      '',
      '之后新记下的要点：',
      '1. 新一（p300）',
      '2. 新二 换行（p400、p500）',
      '',
      '请按要求输出 json。',
    ].join('\n'),
  );
});

test('buildMergeMessage：没有上次整理时写"没有"；消息里没有行首的 [p…] 和"要点清单"，不会被当成批次或清单请求', () => {
  const msg = buildMergeMessage({ previous: [], added: [{ point: '新', ids: ['p1'] }] });
  assert.ok(msg.startsWith('上次整理的结果：\n（没有）\n'));
  assert.ok(!/^\[p\d+\]/m.test(msg));
  assert.ok(!msg.includes('要点清单'));
  assert.ok(msg.includes('json'));
  // 缺省参数不报错
  assert.ok(buildMergeMessage().includes('（没有）'));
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
      '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句：',
      '- 「第一节 起点」：p26673 到 p27689',
      '- （没有小标题）：p27700 到 p28100',
      BATCH_TAIL,
    ].join('\n'),
  );
  assert.equal(SECTIONS_HEAD, '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句：');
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
  assert.ok(msg.endsWith(`${SECTIONS_HEAD}\n- 「上 下」：p1 到 p1\n${KNOWN_TERMS_HEAD}甲\n${BATCH_TAIL}`));
});

test('buildSectionTopMessage：同样的小节名单加一句要求；含 json，行首没有 [p…]，没有"要点清单"', () => {
  const msg = buildSectionTopMessage(sectionsArg);
  assert.equal(
    msg,
    [
      '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句：',
      '- 「第一节 起点」：p26673 到 p27689',
      '- （没有小标题）：p27700 到 p28100',
      '请只输出 json：{"sectionTop":[{"id":"p……","n":1}]}',
    ].join('\n'),
  );
  assert.ok(msg.includes('json'));
  assert.ok(!/^\[p/m.test(msg));
  assert.ok(!msg.includes('要点清单'));
  assert.ok(!msg.includes('书名'));
});

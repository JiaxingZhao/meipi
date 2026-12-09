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
  for (const label of ['core', 'evidence', 'example', 'filler', 'repeat']) {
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

test('PROMPT_VERSION 是 3', () => {
  assert.equal(PROMPT_VERSION, 3);
});

test('SYSTEM_PROMPT 说明句子编号和 key 字段，示例 json 里带新格式的 key，且仍然不含任何变量', () => {
  assert.ok(SYSTEM_PROMPT.includes('{1}'));
  assert.ok(SYSTEM_PROMPT.includes('{2}'));
  assert.ok(SYSTEM_PROMPT.includes('"key":{"claim":[1],"method":[3],"fact":[]}'));
  assert.ok(!SYSTEM_PROMPT.includes('"key":[1,3]'), '旧格式的示例已经删掉');
  assert.ok(SYSTEM_PROMPT.includes('五分之一'));
  assert.ok(SYSTEM_PROMPT.includes('宁少勿多'));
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

test('SYSTEM_PROMPT 里的示例 json 是合法 json，key 是对象，且能通过 validateBatch', () => {
  const line = SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('{"paragraphs"'));
  assert.ok(line, '找得到示例行');
  const example = JSON.parse(line);
  assert.deepEqual(example.paragraphs[0].key, { claim: [1], method: [3], fact: [] });
  const r = validateBatch(example, ['p8426'], { p8426: 3 });
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p8426.marks, [
    { n: 1, type: 'claim' },
    { n: 3, type: 'method' },
  ]);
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

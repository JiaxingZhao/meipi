import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as promptModule from '../src/lib/prompt.js';
import {
  SYSTEM_PROMPT,
  SUPPLEMENT_NOTE,
  BATCH_TAIL,
  buildBatchMessage,
  buildChecklistMessage,
} from '../src/lib/prompt.js';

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
  for (const word of ['skippable', 'summary', 'reason', 'keyPoints', 'terms', 'overview', 'checklist', 'json']) {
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

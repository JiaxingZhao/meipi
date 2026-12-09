import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelJson, validateBatch, validateChecklist } from '../src/lib/validate.js';

test('parseModelJson：空内容、全空白、非字符串都返回 empty', () => {
  assert.deepEqual(parseModelJson(''), { ok: false, error: 'empty' });
  assert.deepEqual(parseModelJson('   \n\t  '), { ok: false, error: 'empty' });
  assert.deepEqual(parseModelJson(undefined), { ok: false, error: 'empty' });
  assert.deepEqual(parseModelJson(null), { ok: false, error: 'empty' });
});

test('parseModelJson：非法 json 返回 invalid_json', () => {
  assert.deepEqual(parseModelJson('{"paragraphs": ['), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('not json'), { ok: false, error: 'invalid_json' });
});

test('parseModelJson：合法 json 先 trim 再解析', () => {
  assert.deepEqual(parseModelJson('  \n{"a": 1}\n '), { ok: true, value: { a: 1 } });
});

function item(id, extra = {}) {
  return { id, label: 'evidence', skippable: false, summary: '概括', reason: '', ...extra };
}

test('validateBatch：正常返回', () => {
  const value = {
    paragraphs: [item('p1', { label: 'core' }), item('p2', { label: 'filler', skippable: true, reason: '过渡' })],
    keyPoints: ['要点一'],
    terms: [{ term: '术语', explain: '解释' }],
  };
  const r = validateBatch(value, ['p1', 'p2']);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.extra, []);
  assert.deepEqual(r.results.p1, { label: 'core', skippable: false, summary: '概括', reason: '' });
  assert.deepEqual(r.results.p2, { label: 'filler', skippable: true, summary: '概括', reason: '过渡' });
  assert.deepEqual(r.keyPoints, ['要点一']);
  assert.deepEqual(r.terms, [{ term: '术语', explain: '解释' }]);
});

test('validateBatch：缺失的 id 进入 missing', () => {
  const r = validateBatch({ paragraphs: [item('p2')] }, ['p1', 'p2', 'p3']);
  assert.deepEqual(Object.keys(r.results), ['p2']);
  assert.deepEqual(r.missing, ['p1', 'p3']);
});

test('validateBatch：多余的 id 进入 extra 并被丢弃', () => {
  const r = validateBatch({ paragraphs: [item('p1'), item('p9'), item('p9'), item('p8')] }, ['p1']);
  assert.deepEqual(Object.keys(r.results), ['p1']);
  assert.deepEqual(r.extra, ['p9', 'p8']);
  assert.deepEqual(r.missing, []);
});

test('validateBatch：非法 label 算作缺失', () => {
  const value = { paragraphs: [item('p1', { label: 'bogus' }), item('p2', { label: 'CORE' }), item('p3', { label: undefined })] };
  const r = validateBatch(value, ['p1', 'p2', 'p3']);
  assert.deepEqual(r.results, {});
  assert.deepEqual(r.missing, ['p1', 'p2', 'p3']);
});

test('validateBatch：core 被强制设为不可跳过', () => {
  const r = validateBatch({ paragraphs: [item('p1', { label: 'core', skippable: true })] }, ['p1']);
  assert.equal(r.results.p1.skippable, false);
  const r2 = validateBatch({ paragraphs: [item('p1', { label: 'core', skippable: 'true' })] }, ['p1']);
  assert.equal(r2.results.p1.skippable, false);
});

test('validateBatch：skippable 可以从字符串转换，缺失时按 label 给默认值', () => {
  const r = validateBatch(
    {
      paragraphs: [
        item('p1', { label: 'filler', skippable: 'true' }),
        item('p2', { label: 'evidence', skippable: ' False ' }),
        item('p3', { label: 'repeat', skippable: undefined }),
        item('p4', { label: 'example', skippable: 'maybe' }),
      ],
    },
    ['p1', 'p2', 'p3', 'p4'],
  );
  assert.equal(r.results.p1.skippable, true);
  assert.equal(r.results.p2.skippable, false);
  assert.equal(r.results.p3.skippable, true);
  assert.equal(r.results.p4.skippable, false);
});

test('validateBatch：summary 截断到 80 字，reason 截断到 60 字，且先 trim', () => {
  const r = validateBatch(
    { paragraphs: [item('p1', { summary: '  ' + '字'.repeat(100) + '  ', reason: '由'.repeat(70), label: 'filler', skippable: true })] },
    ['p1'],
  );
  assert.equal(Array.from(r.results.p1.summary).length, 80);
  assert.equal(Array.from(r.results.p1.reason).length, 60);

  const short = validateBatch({ paragraphs: [item('p1', { summary: '  短  ', reason: 5 })] }, ['p1']);
  assert.equal(short.results.p1.summary, '短');
  assert.equal(short.results.p1.reason, '5');

  // 代理对（emoji）按一个字符计，不会被截成两半
  const emoji = validateBatch({ paragraphs: [item('p1', { summary: '😀'.repeat(81) })] }, ['p1']);
  assert.equal(Array.from(emoji.results.p1.summary).length, 80);
  assert.ok(!emoji.results.p1.summary.includes('�'));
});

test('validateBatch：keyPoints 只保留非空字符串，terms 只保留 term 和 explain 都非空的项', () => {
  const r = validateBatch(
    {
      paragraphs: [],
      keyPoints: ['  有效  ', '', '   ', 3, null, { a: 1 }, '另一条'],
      terms: [
        { term: '甲', explain: '解释甲' },
        { term: '', explain: '没有词' },
        { term: '乙', explain: '  ' },
        { term: '丙' },
        null,
        'x',
      ],
    },
    [],
  );
  assert.deepEqual(r.keyPoints, ['有效', '另一条']);
  assert.deepEqual(r.terms, [{ term: '甲', explain: '解释甲' }]);
});

test('validateBatch：结构完全不对时全部算缺失，不抛异常', () => {
  for (const value of [null, undefined, 42, 'x', [], {}, { paragraphs: 'x' }, { paragraphs: [null, 1, 'a'] }]) {
    const r = validateBatch(value, ['p1']);
    assert.deepEqual(r.results, {});
    assert.deepEqual(r.missing, ['p1']);
    assert.deepEqual(r.keyPoints, []);
    assert.deepEqual(r.terms, []);
  }
});

test('validateBatch：重复 id 保留第一个有效的', () => {
  const r = validateBatch(
    { paragraphs: [item('p1', { label: 'bogus' }), item('p1', { summary: '第二个' }), item('p1', { summary: '第三个' })] },
    ['p1'],
  );
  assert.equal(r.results.p1.summary, '第二个');
});

test('validateChecklist：point 为空的项被丢弃，paragraphIds 只保留已知 id', () => {
  const r = validateChecklist(
    {
      overview: '  本章概要  ',
      checklist: [
        { point: '要点一', paragraphIds: ['p1', 'p9', 'p1', 'p2'] },
        { point: '   ', paragraphIds: ['p1'] },
        { paragraphIds: ['p1'] },
        { point: '要点二' },
        { point: '要点三', paragraphIds: 'p1' },
        null,
      ],
    },
    ['p1', 'p2'],
  );
  assert.equal(r.overview, '本章概要');
  assert.deepEqual(r.checklist, [
    { point: '要点一', paragraphIds: ['p1', 'p2'] },
    { point: '要点二', paragraphIds: [] },
    { point: '要点三', paragraphIds: [] },
  ]);
});

test('validateChecklist：overview 转成字符串，结构不对时返回空结果', () => {
  assert.equal(validateChecklist({ overview: 123, checklist: [] }, []).overview, '123');
  assert.deepEqual(validateChecklist(null, []), { overview: '', checklist: [] });
  assert.deepEqual(validateChecklist({ checklist: 'x' }, []), { overview: '', checklist: [] });
  // knownIds 可以是 Set
  const r = validateChecklist({ checklist: [{ point: 'a', paragraphIds: ['p1'] }] }, new Set(['p1']));
  assert.deepEqual(r.checklist[0].paragraphIds, ['p1']);
});

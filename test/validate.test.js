import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelJson, validateBatch, validateChecklist, validateSectionTop } from '../src/lib/validate.js';
import { LIMITS } from '../src/lib/config.js';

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

// 不支持 JSON 输出模式的模型（glm-5.2、glm-4.7-flash）可能把 json 包在代码块里，或者前后带一句说明
test('parseModelJson：整段是代码块时取块里的内容，有没有语言名都行', () => {
  const want = { ok: true, value: { a: 1, b: [2, 3] } };
  assert.deepEqual(parseModelJson('```json\n{"a": 1, "b": [2, 3]}\n```'), want);
  assert.deepEqual(parseModelJson('```\n{"a": 1, "b": [2, 3]}\n```'), want);
  assert.deepEqual(parseModelJson('```JSON\r\n{"a": 1, "b": [2, 3]}\r\n```'), want);
  assert.deepEqual(parseModelJson('  \n```json\n{"a": 1, "b": [2, 3]}\n```\n  '), want);
  assert.deepEqual(parseModelJson('```json\n{\n  "a": 1,\n  "b": [2, 3]\n}\n\n```'), want);
  assert.deepEqual(parseModelJson('```{"a": 1, "b": [2, 3]}```'), want);
});

test('parseModelJson：前后有说明文字时取第一个 { 到最后一个 } 之间的内容', () => {
  assert.deepEqual(parseModelJson('好的，结果如下：\n{"a": 1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(parseModelJson('{"a": 1}\n以上是分析结果。'), { ok: true, value: { a: 1 } });
  assert.deepEqual(parseModelJson('结果：\n```json\n{"a": {"b": 2}}\n```\n希望对你有帮助。'), { ok: true, value: { a: { b: 2 } } });
  // 字符串里带花括号和代码块标记也不影响：整段本来就是合法 json，第一步就解析成功
  assert.deepEqual(parseModelJson('{"a": "x } ``` { y"}'), { ok: true, value: { a: 'x } ``` { y' } });
});

test('parseModelJson：真正不合法的仍然是 invalid_json（代码块里不是 json、花括号不成对、被截断）', () => {
  assert.deepEqual(parseModelJson('```json\nnot json\n```'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('```json\n{"a": 1\n```'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('```json\n{"a": 1,'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('说明 {a} 说明'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('} 倒过来 {'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('{'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('``````'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('```'), { ok: false, error: 'invalid_json' });
});

test('parseModelJson：代码块里是空的当 invalid_json，全空白的整段仍是 empty', () => {
  assert.deepEqual(parseModelJson('```json\n\n```'), { ok: false, error: 'invalid_json' });
  assert.deepEqual(parseModelJson('  \n  '), { ok: false, error: 'empty' });
});

function item(id, extra = {}) {
  return { id, label: 'evidence', skippable: false, summary: '概括', reason: '', ...extra };
}

test('validateBatch：正常返回', () => {
  const value = {
    paragraphs: [item('p1', { label: 'core' }), item('p2', { label: 'filler', skippable: true, reason: '过渡' })],
    keyPoints: [{ point: '要点一', ids: ['p1'] }],
    terms: [{ term: '术语', explain: '解释' }],
  };
  const r = validateBatch(value, ['p1', 'p2']);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.extra, []);
  assert.deepEqual(r.results.p1, { label: 'core', skippable: false, summary: '概括', reason: '', marks: [] });
  assert.deepEqual(r.results.p2, { label: 'filler', skippable: true, summary: '概括', reason: '过渡', marks: [] });
  assert.deepEqual(r.keyPoints, [{ point: '要点一', ids: ['p1'] }]);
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

test('validateBatch：skippable 可以从字符串转换，缺失或不是布尔值时一律按 false，不按 label 补默认值', () => {
  const r = validateBatch(
    {
      paragraphs: [
        item('p1', { label: 'filler', skippable: 'true' }),
        item('p2', { label: 'evidence', skippable: ' False ' }),
        item('p3', { label: 'repeat', skippable: undefined }),
        item('p4', { label: 'example', skippable: 'maybe' }),
        item('p5', { label: 'filler', skippable: null }),
        item('p6', { label: 'repeat', skippable: 1 }),
        item('p7', { label: 'filler', skippable: undefined }),
      ],
    },
    ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'],
  );
  assert.equal(r.results.p1.skippable, true);
  assert.equal(r.results.p2.skippable, false);
  // filler 和 repeat 缺失 skippable 时也是 false：误标可跳过的代价比漏标大
  assert.equal(r.results.p3.skippable, false);
  assert.equal(r.results.p4.skippable, false);
  assert.equal(r.results.p5.skippable, false);
  assert.equal(r.results.p6.skippable, false);
  assert.equal(r.results.p7.skippable, false);
  // 没有 skippable 字段（不是值为 undefined）的情形同样
  const bare = validateBatch({ paragraphs: [{ id: 'p1', label: 'repeat', summary: 's', reason: '重复' }] }, ['p1']);
  assert.equal(bare.results.p1.skippable, false);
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

test('validateBatch：keyPoints 只保留 point 非空的项（字符串当旧格式），terms 只保留 term 和 explain 都非空的项', () => {
  const r = validateBatch(
    {
      paragraphs: [],
      keyPoints: ['  有效  ', '', '   ', 3, null, { a: 1 }, { point: '  ' }, { point: 5 }, [], '另一条'],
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
  // 没有本批段落时没有兜底的 id，ids 为空
  assert.deepEqual(r.keyPoints, [
    { point: '有效', ids: [] },
    { point: '另一条', ids: [] },
  ]);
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

// ---------- key 与 marks ----------

// 返回完整的 marks：[{ n, type, level }]
function fullMarksOf(key, count, extra = {}) {
  const r = validateBatch({ paragraphs: [item('p1', { key, ...extra })] }, ['p1'], { p1: count });
  assert.deepEqual(r.missing, [], 'key 的问题不算缺失');
  return r.results.p1.marks;
}

// 只看 { n, type }：编号和类型的规则在下面的测试里先测，重要度（level）在后面单独测。
function marksOf(key, count, extra = {}) {
  return fullMarksOf(key, count, extra).map(({ n, type }) => ({ n, type }));
}

// 只看编号：下面这些测试关心的是编号的过滤规则，类型在后面单独测。key 用数组（旧格式）时全部是 claim。
function keyOf(key, count, extra = {}) {
  return marksOf(key, count, extra).map((m) => m.n);
}

test('validateBatch：key 是整数数组，保留范围内的编号', () => {
  assert.deepEqual(keyOf([1, 3], 3), [1, 3]);
  assert.deepEqual(keyOf([2], 5), [2]);
  assert.deepEqual(keyOf([], 3), []);
  // 恰好等于单元数的编号保留，等于 0 或多 1 的丢弃
  assert.deepEqual(keyOf([1, 3], 3), [1, 3]);
  assert.deepEqual(keyOf([0, 4], 3), []);
});

test('validateBatch：key 越界的编号被丢弃', () => {
  assert.deepEqual(keyOf([0, 1, 4, 99, -1, -3, 2], 3), [1, 2]);
  assert.deepEqual(keyOf([1, 2], 1), [1]);
});

test('validateBatch：key 里不是整数的项被丢弃，布尔值和 null 不会被当成 1 和 0', () => {
  assert.deepEqual(keyOf([1.5, 'a', null, true, false, {}, [1], undefined, 2.0, '', '  ', '1.5', '-1', '1e1', 'x2'], 3), [2]);
  assert.deepEqual(keyOf([NaN, Infinity, -Infinity, 1], 3), [1]);
});

test('validateBatch：key 接受数字字符串', () => {
  assert.deepEqual(keyOf(['2', ' 3 ', 1], 3), [1, 2, 3]);
  assert.deepEqual(keyOf(['01'], 3), [1]);
});

test('validateBatch：key 去重并按升序排列', () => {
  assert.deepEqual(keyOf([3, 1, 3, 2, 1, '2'], 3), [1, 2, 3]);
  assert.deepEqual(keyOf([5, 2, 4], 5), [2, 4, 5]);
});

test('validateBatch：key 缺失或既不是数组也不是对象时 marks 为空数组，不算这一段缺失', () => {
  for (const bad of [undefined, null, 1, '1,2', '[1,2]', true, false, '']) {
    assert.deepEqual(marksOf(bad, 3), [], String(bad));
  }
  const r = validateBatch({ paragraphs: [{ id: 'p1', label: 'evidence', skippable: false, summary: 's', reason: '' }] }, ['p1'], { p1: 3 });
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p1.marks, []);
});

test('validateBatch：skippable 为 true 的段落 marks 强制为空数组', () => {
  assert.deepEqual(keyOf([1, 2], 3, { label: 'filler', skippable: true }), []);
  assert.deepEqual(keyOf([1, 2], 3, { label: 'evidence', skippable: 'true' }), []);
  // skippable 缺失时按 false：repeat 的 marks 照常保留
  assert.deepEqual(keyOf([1, 2], 3, { label: 'repeat', skippable: undefined }), [1, 2]);
  // 不可跳过的段落保留 marks；core 的 skippable 被强制为 false，所以 marks 保留
  assert.deepEqual(keyOf([1, 2], 3, { label: 'evidence', skippable: false }), [1, 2]);
  assert.deepEqual(keyOf([1, 2], 3, { label: 'core', skippable: true }), [1, 2]);
  // skippable 为 true 时其余字段照常
  const r = validateBatch({ paragraphs: [item('p1', { label: 'filler', skippable: true, reason: '过渡', key: [1] })] }, ['p1'], { p1: 2 });
  assert.deepEqual(r.results.p1, { label: 'filler', skippable: true, summary: '概括', reason: '过渡', marks: [] });
  // 对象格式同样被清空
  assert.deepEqual(marksOf({ claim: [1], method: [2], fact: [3] }, 3, { label: 'filler', skippable: true }), []);
});

test('validateBatch：没有 unitCounts、或 unitCounts 里没有这个 id、或单元数为 0 时 marks 为空数组', () => {
  const obj = { claim: [1], method: [2] };
  for (const key of [[1, 2], obj]) {
    const value = { paragraphs: [item('p1', { key }), item('p2', { key })] };
    assert.deepEqual(validateBatch(value, ['p1', 'p2']).results.p1.marks, []);
    assert.deepEqual(validateBatch(value, ['p1', 'p2'], null).results.p1.marks, []);
    assert.deepEqual(validateBatch(value, ['p1', 'p2'], {}).results.p1.marks, []);
    const partial = validateBatch(value, ['p1', 'p2'], { p1: 2 });
    assert.deepEqual(partial.results.p1.marks.map((m) => m.n), [1, 2]);
    assert.deepEqual(partial.results.p2.marks, []);
    assert.deepEqual(validateBatch(value, ['p1', 'p2'], { p1: 0, p2: 0 }).results.p1.marks, []);
    assert.deepEqual(partial.missing, []);
  }
});

test('validateBatch：各段的 key 按各自的单元数校验', () => {
  const value = { paragraphs: [item('p1', { key: [1, 2, 3] }), item('p2', { key: [1, 2, 3] })] };
  const r = validateBatch(value, ['p1', 'p2'], { p1: 2, p2: 3 });
  assert.deepEqual(r.results.p1.marks.map((m) => m.n), [1, 2]);
  assert.deepEqual(r.results.p2.marks.map((m) => m.n), [1, 2, 3]);
});

test('validateBatch：key 是对象时按类型给出 marks，按编号升序，类型顺序和编号顺序可以交错', () => {
  assert.deepEqual(marksOf({ claim: [1], method: [3], fact: [] }, 3), [
    { n: 1, type: 'claim' },
    { n: 3, type: 'method' },
  ]);
  // 对象里键的书写顺序、各类的编号顺序都不影响结果：按编号升序
  assert.deepEqual(marksOf({ fact: [4, 2], method: [5, 1], claim: [3] }, 5), [
    { n: 1, type: 'method' },
    { n: 2, type: 'fact' },
    { n: 3, type: 'claim' },
    { n: 4, type: 'fact' },
    { n: 5, type: 'method' },
  ]);
  // 缺少某一类、整个对象为空，都不报错
  assert.deepEqual(marksOf({ fact: [2] }, 3), [{ n: 2, type: 'fact' }]);
  assert.deepEqual(marksOf({}, 3), []);
  assert.deepEqual(marksOf({ claim: [], method: [], fact: [] }, 3), []);
});

test('validateBatch：每一类的编号沿用同样的规则：数字字符串、去重、越界和非法值丢弃', () => {
  assert.deepEqual(
    marksOf({ claim: ['2', ' 1 ', 1, 9, 0, -1, 1.5, null, true, 'x'], method: [3, 3, '3'], fact: 'abc' }, 3),
    [
      { n: 1, type: 'claim' },
      { n: 2, type: 'claim' },
      { n: 3, type: 'method' },
    ],
  );
  // 某一类不是数组（对象、数字、null）时这一类为空，其余类照常
  assert.deepEqual(marksOf({ claim: { 0: 1 }, method: 2, fact: [3] }, 3), [{ n: 3, type: 'fact' }]);
  assert.deepEqual(marksOf({ claim: null, method: undefined, fact: [1] }, 3), [{ n: 1, type: 'fact' }]);
  // 编号上限按单元数
  assert.deepEqual(marksOf({ claim: [1, 2], fact: [2, 3] }, 2), [
    { n: 1, type: 'claim' },
    { n: 2, type: 'claim' },
  ]);
});

test('validateBatch：同一个编号出现在多类时，保留先处理到的类，优先级是 claim、method、fact', () => {
  // 类型顺序和编号顺序交错：3 同时在 claim 和 method，1 在 method 和 fact，2 只在 fact
  assert.deepEqual(marksOf({ claim: [3], method: [1, 3], fact: [2, 1] }, 3), [
    { n: 1, type: 'method' },
    { n: 2, type: 'fact' },
    { n: 3, type: 'claim' },
  ]);
  assert.deepEqual(marksOf({ claim: [1], method: [1], fact: [1] }, 1), [{ n: 1, type: 'claim' }]);
  assert.deepEqual(marksOf({ method: [2], fact: [2] }, 2), [{ n: 2, type: 'method' }]);
  // 键的书写顺序不影响优先级
  assert.deepEqual(marksOf({ fact: [1], method: [1], claim: [1] }, 1), [{ n: 1, type: 'claim' }]);
  assert.deepEqual(marksOf({ fact: [1], method: [1] }, 1), [{ n: 1, type: 'method' }]);
});

test('validateBatch：key 是旧格式的数组时全部当 claim', () => {
  assert.deepEqual(marksOf([3, 1, '2', 1, 9], 3), [
    { n: 1, type: 'claim' },
    { n: 2, type: 'claim' },
    { n: 3, type: 'claim' },
  ]);
  assert.deepEqual(marksOf([], 3), []);
});

test('validateBatch：对象里未知的类型名一律忽略，大小写不同也算未知', () => {
  assert.deepEqual(marksOf({ claim: [1], opinion: [2], Method: [3], FACT: [3], other: [1, 2, 3] }, 3), [{ n: 1, type: 'claim' }]);
  assert.deepEqual(marksOf({ opinion: [1], bogus: [2] }, 3), []);
  // 对象自带的名字不会被当成类型
  assert.deepEqual(marksOf({ constructor: [1], toString: [2] }, 3), []);
  assert.deepEqual(marksOf(JSON.parse('{"__proto__":[1],"claim":[2]}'), 3), [{ n: 2, type: 'claim' }]);
});

test('validateBatch：对象格式的 key 同样受 unitCounts 限制，且各段按各自的单元数', () => {
  const value = {
    paragraphs: [item('p1', { key: { claim: [1, 2, 3], fact: [4] } }), item('p2', { key: { claim: [1, 2, 3], fact: [4] } })],
  };
  const r = validateBatch(value, ['p1', 'p2'], { p1: 2, p2: 4 });
  assert.deepEqual(r.results.p1.marks, [
    { n: 1, type: 'claim', level: 2 },
    { n: 2, type: 'claim', level: 2 },
  ]);
  assert.deepEqual(r.results.p2.marks, [
    { n: 1, type: 'claim', level: 2 },
    { n: 2, type: 'claim', level: 2 },
    { n: 3, type: 'claim', level: 2 },
    { n: 4, type: 'fact', level: 2 },
  ]);
});

// ---------- minor 与重要度 level ----------

test('validateBatch：编号在 minor 里 level 为 1，不在为 2', () => {
  assert.deepEqual(fullMarksOf({ claim: [1, 4], method: [3], fact: [2], minor: [3] }, 4), [
    { n: 1, type: 'claim', level: 2 },
    { n: 2, type: 'fact', level: 2 },
    { n: 3, type: 'method', level: 1 },
    { n: 4, type: 'claim', level: 2 },
  ]);
  assert.deepEqual(fullMarksOf({ fact: [1, 2], minor: [1] }, 2), [
    { n: 1, type: 'fact', level: 1 },
    { n: 2, type: 'fact', level: 2 },
  ]);
});

test('validateBatch：key 里的 top 一律忽略，模型就算给了也不会得到 3 级，level 只有 1 和 2', () => {
  assert.deepEqual(fullMarksOf({ claim: [1, 2], top: [1] }, 2), [
    { n: 1, type: 'claim', level: 2 },
    { n: 2, type: 'claim', level: 2 },
  ]);
  // 同时在 top 和 minor 里：只看 minor
  assert.deepEqual(fullMarksOf({ claim: [1, 2], top: [1, 2], minor: [1] }, 2).map((m) => m.level), [1, 2]);
  // 只在 top 里、不在任何类型数组里的编号不会变成划线句
  assert.deepEqual(fullMarksOf({ claim: [1], top: [1, 2] }, 3), [{ n: 1, type: 'claim', level: 2 }]);
  assert.deepEqual(fullMarksOf({ top: [1] }, 3), []);
  const all = fullMarksOf({ claim: [1, 2, 3], method: [4], fact: [5], top: [1, 2, 3, 4, 5], minor: [5] }, 5);
  assert.ok(all.every((m) => m.level === 1 || m.level === 2));
});

test('validateBatch：minor 的编号规则同类型数组：数字字符串、去重、越界和非法值丢弃', () => {
  const marks = fullMarksOf({ claim: [1, 2, 3], minor: ['2', 2, 9, 0, -1, 1.5, null, true, 'x', ' 3 '] }, 3);
  assert.deepEqual(marks.map((m) => m.level), [2, 1, 1]);
});

test('validateBatch：只出现在 minor 里、不在任何类型数组里的编号被忽略，不会变成划线句', () => {
  assert.deepEqual(fullMarksOf({ claim: [1], minor: [1, 2, 3] }, 3), [{ n: 1, type: 'claim', level: 1 }]);
  assert.deepEqual(fullMarksOf({ minor: [2] }, 3), []);
  assert.deepEqual(fullMarksOf({ claim: [], method: [], fact: [], minor: [2] }, 3), []);
});

test('validateBatch：minor 不是数组或缺失时当空数组，全部是 2 级', () => {
  for (const bad of [undefined, null, 1, 'abc', true, { 0: 1 }]) {
    assert.deepEqual(fullMarksOf({ claim: [1, 2], minor: bad }, 2).map((m) => m.level), [2, 2], String(bad));
  }
});

test('validateBatch：没有 minor 的对象，或纯数组，全部是 2 级', () => {
  assert.deepEqual(fullMarksOf({ claim: [1], method: [2], fact: [3] }, 3).map((m) => m.level), [2, 2, 2]);
  assert.deepEqual(fullMarksOf([1, 2], 3).map((m) => m.level), [2, 2]);
});

test('validateBatch：同一个编号在多类里仍保留先处理到的类型，level 只由 minor 决定', () => {
  assert.deepEqual(fullMarksOf({ fact: [1], method: [1], claim: [1], minor: [1] }, 1), [{ n: 1, type: 'claim', level: 1 }]);
});

test('validateBatch：skippable 为 true 的段落，有 minor 也没有 marks', () => {
  assert.deepEqual(fullMarksOf({ claim: [1], minor: [1] }, 2, { label: 'filler', skippable: true }), []);
});

// ---------- heading ----------

test('validateBatch：label 为 heading 是合法的 label，summary 照常保留', () => {
  const r = validateBatch(
    { paragraphs: [item('p1', { label: 'heading', skippable: false, summary: '决策树', reason: '' })] },
    ['p1'],
    { p1: 1 },
  );
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p1, { label: 'heading', skippable: false, summary: '决策树', reason: '', marks: [] });
});

test('validateBatch：label 为 heading 时模型给了 key 也被清空，marks 是空数组', () => {
  const r = validateBatch(
    { paragraphs: [item('p1', { label: 'heading', summary: '决策树', key: { claim: [1], method: [2], fact: [], minor: [2] } })] },
    ['p1'],
    { p1: 3 },
  );
  assert.deepEqual(r.results.p1.marks, []);
  // 旧格式的数组 key 也一样
  const old = validateBatch({ paragraphs: [item('p1', { label: 'heading', key: [1, 2] })] }, ['p1'], { p1: 3 });
  assert.deepEqual(old.results.p1.marks, []);
});

test('validateBatch：label 为 heading 时 skippable 给了 true（布尔或字符串）也被改成 false，缺失时也是 false', () => {
  for (const skippable of [true, 'true', 'TRUE', undefined, 'maybe']) {
    const r = validateBatch({ paragraphs: [item('p1', { label: 'heading', skippable })] }, ['p1'], { p1: 2 });
    assert.equal(r.results.p1.skippable, false, String(skippable));
  }
});

test('validateBatch：label 为 heading 时 reason 被置空，即使模型给了跳过理由', () => {
  const r = validateBatch({ paragraphs: [item('p1', { label: 'heading', skippable: true, reason: '标题，无正文信息' })] }, ['p1']);
  assert.equal(r.results.p1.reason, '');
  assert.equal(r.results.p1.skippable, false);
});

test('validateBatch：heading 和其他 label 混在一批里，只有 heading 被清理', () => {
  const r = validateBatch(
    {
      paragraphs: [
        item('p1', { label: 'heading', skippable: true, reason: '标题', key: { claim: [1] } }),
        item('p2', { label: 'evidence', key: { claim: [1] } }),
        item('p3', { label: 'filler', skippable: true, reason: '过渡' }),
      ],
    },
    ['p1', 'p2', 'p3'],
    { p1: 1, p2: 1, p3: 1 },
  );
  assert.deepEqual(r.results.p1.marks, []);
  assert.deepEqual(r.results.p2.marks, [{ n: 1, type: 'claim', level: 2 }]);
  assert.deepEqual(r.results.p3, { label: 'filler', skippable: true, summary: '概括', reason: '过渡', marks: [] });
});

// ---------- exercise ----------

test('validateBatch：label 为 exercise 是合法的 label，summary 照常保留', () => {
  const r = validateBatch(
    { paragraphs: [item('p1', { label: 'exercise', skippable: false, summary: '第 3 题的选项', reason: '' })] },
    ['p1'],
    { p1: 1 },
  );
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p1, { label: 'exercise', skippable: false, summary: '第 3 题的选项', reason: '', marks: [] });
});

// ---------- 版本 10：输出里不写空字段 ----------
// 旧格式每段都写全 reason、key（空数组也写），新格式只写有内容的字段。同一批内容两种写法的校验结果必须完全相同。

const FULL_KEY_EMPTY = { claim: [], method: [], fact: [], minor: [] };

// 一批段落：同一批内容，旧的完整格式。heading 的 summary 填标题原文（旧格式的要求）。
function fullFormatBatch() {
  return {
    paragraphs: [
      { id: 'p1', summary: '核心观点', label: 'core', skippable: false, reason: '', key: { claim: [2], method: [], fact: [4], minor: [4] } },
      { id: 'p2', summary: '重复前文', label: 'repeat', skippable: true, reason: '重复 p1 的观点', key: FULL_KEY_EMPTY },
      { id: 'p3', summary: '一个论据', label: 'evidence', skippable: false, reason: '', key: FULL_KEY_EMPTY },
      { id: 'p4', summary: '第一节 起点', label: 'heading', skippable: false, reason: '', key: FULL_KEY_EMPTY },
      { id: 'p5', summary: '思考题', label: 'exercise', skippable: false, reason: '', key: FULL_KEY_EMPTY },
      { id: 'p6', summary: '只有方法', label: 'evidence', skippable: false, reason: '', key: { claim: [], method: [1, 3], fact: [], minor: [] } },
    ],
    keyPoints: [{ point: '要点', ids: ['p1'] }],
    terms: [],
    sectionTop: [],
  };
}

// 同一批内容的新格式：不可跳过的段落不写 reason，没有的类和 minor 不写，没有任何划线句时不写 key，
// 可跳过的段落不写 key，heading 只有 id 和 label，exercise 只有 id、summary、label。
function omitFormatBatch() {
  return {
    paragraphs: [
      { id: 'p1', summary: '核心观点', label: 'core', skippable: false, key: { claim: [2], fact: [4], minor: [4] } },
      { id: 'p2', summary: '重复前文', label: 'repeat', skippable: true, reason: '重复 p1 的观点' },
      { id: 'p3', summary: '一个论据', label: 'evidence', skippable: false },
      { id: 'p4', label: 'heading' },
      { id: 'p5', summary: '思考题', label: 'exercise' },
      { id: 'p6', summary: '只有方法', label: 'evidence', skippable: false, key: { method: [1, 3] } },
    ],
    keyPoints: [{ point: '要点', ids: ['p1'] }],
    terms: [],
    sectionTop: [],
  };
}

const IDS6 = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
const COUNTS6 = { p1: 4, p2: 2, p3: 3, p4: 1, p5: 2, p6: 3 };

test('validateBatch：同一批内容用旧的完整格式和新的省略格式，结果完全相同（只有 heading 的 summary 不同：新格式是空串）', () => {
  const old = validateBatch(fullFormatBatch(), IDS6, COUNTS6);
  const next = validateBatch(omitFormatBatch(), IDS6, COUNTS6);
  assert.deepEqual(old.missing, []);
  assert.deepEqual(next.missing, []);
  assert.equal(old.results.p4.summary, '第一节 起点');
  assert.equal(next.results.p4.summary, '');
  // 除了 heading 的 summary，其余逐项相同
  const patched = structuredClone(old);
  patched.results.p4.summary = '';
  assert.deepEqual(next, patched);
  // 新格式的每一段都得到了完整的结果结构
  for (const id of IDS6) assert.deepEqual(Object.keys(next.results[id]), ['label', 'skippable', 'summary', 'reason', 'marks']);
  assert.deepEqual(next.results.p1.marks, [
    { n: 2, type: 'claim', level: 2 },
    { n: 4, type: 'fact', level: 1 },
  ]);
  assert.deepEqual(next.results.p2, { label: 'repeat', skippable: true, summary: '重复前文', reason: '重复 p1 的观点', marks: [] });
  assert.deepEqual(next.results.p4, { label: 'heading', skippable: false, summary: '', reason: '', marks: [] });
  assert.deepEqual(next.results.p5, { label: 'exercise', skippable: false, summary: '思考题', reason: '', marks: [] });
});

test('validateBatch：省略 reason、key、summary、skippable 都能接受：缺 skippable 按 false，缺 key 时 marks 为空，缺 summary 是空串，不算这一段缺失', () => {
  const r = validateBatch(
    { paragraphs: [{ id: 'p1', label: 'evidence' }, { id: 'p2', label: 'core', skippable: false }, { id: 'p3', label: 'repeat', skippable: true }] },
    ['p1', 'p2', 'p3'],
    { p1: 2, p2: 2, p3: 2 },
  );
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.results.p1, { label: 'evidence', skippable: false, summary: '', reason: '', marks: [] });
  assert.deepEqual(r.results.p2, { label: 'core', skippable: false, summary: '', reason: '', marks: [] });
  // 可跳过但没写理由：理由是空串
  assert.deepEqual(r.results.p3, { label: 'repeat', skippable: true, summary: '', reason: '', marks: [] });
});

test('validateBatch：key 只写部分类时 marks 正确：没写的类当空数组，没写 minor 时全是 2 级', () => {
  const marks = (key, count = 6) => validateBatch({ paragraphs: [{ id: 'p1', label: 'evidence', skippable: false, key }] }, ['p1'], { p1: count }).results.p1.marks;
  // 只有 claim 和 minor
  assert.deepEqual(marks({ claim: [1, 3], minor: [3] }), [
    { n: 1, type: 'claim', level: 2 },
    { n: 3, type: 'claim', level: 1 },
  ]);
  // 只有 method
  assert.deepEqual(marks({ method: [2] }), [{ n: 2, type: 'method', level: 2 }]);
  // 只有 fact 和 method，类型顺序和编号顺序交错
  assert.deepEqual(marks({ fact: [1], method: [4, 2] }), [
    { n: 1, type: 'fact', level: 2 },
    { n: 2, type: 'method', level: 2 },
    { n: 4, type: 'method', level: 2 },
  ]);
  // minor 里的编号不在任何类里：忽略，不会变成划线句
  assert.deepEqual(marks({ claim: [2], minor: [5] }), [{ n: 2, type: 'claim', level: 2 }]);
  // 只有 minor：没有划线句
  assert.deepEqual(marks({ minor: [2] }), []);
  // 空对象、不写任何类：没有划线句，不算缺失
  assert.deepEqual(marks({}), []);
  // 部分类的数组仍然受单元数限制
  assert.deepEqual(marks({ claim: [1, 9], fact: [7] }, 3), [{ n: 1, type: 'claim', level: 2 }]);
});

test('validateBatch：可跳过的段落模型如果还是写了 key，照旧被清空；不可跳过的段落写了 reason 照旧保留', () => {
  const r = validateBatch(
    {
      paragraphs: [
        { id: 'p1', summary: '甲', label: 'repeat', skippable: true, reason: '重复', key: { claim: [1] } },
        { id: 'p2', summary: '乙', label: 'evidence', skippable: false, reason: '多写的理由', key: { claim: [1] } },
      ],
    },
    ['p1', 'p2'],
    { p1: 2, p2: 2 },
  );
  assert.deepEqual(r.results.p1.marks, []);
  assert.equal(r.results.p2.reason, '多写的理由');
  assert.deepEqual(r.results.p2.marks, [{ n: 1, type: 'claim', level: 2 }]);
});

test('validateBatch：label 为 exercise 时 skippable 强制为 false（给了 true、字符串 true、缺失都一样），reason 置空，key 清空', () => {
  for (const skippable of [true, 'true', 'TRUE', undefined, 'maybe']) {
    const r = validateBatch(
      { paragraphs: [item('p1', { label: 'exercise', skippable, reason: '只是选项', key: { claim: [1], method: [2], minor: [2] } })] },
      ['p1'],
      { p1: 3 },
    );
    assert.deepEqual(r.results.p1, { label: 'exercise', skippable: false, summary: '概括', reason: '', marks: [] }, String(skippable));
  }
  // 旧格式的数组 key 也一样
  assert.deepEqual(validateBatch({ paragraphs: [item('p1', { label: 'exercise', key: [1, 2] })] }, ['p1'], { p1: 3 }).results.p1.marks, []);
});

test('validateBatch：exercise 和其他 label 混在一批里，只有 exercise 被清理', () => {
  const r = validateBatch(
    {
      paragraphs: [
        item('p1', { label: 'exercise', skippable: true, reason: '选项', key: { claim: [1] } }),
        item('p2', { label: 'evidence', key: { claim: [1] } }),
        item('p3', { label: 'filler', skippable: true, reason: '过渡' }),
      ],
    },
    ['p1', 'p2', 'p3'],
    { p1: 1, p2: 1, p3: 1 },
  );
  assert.deepEqual(r.results.p1, { label: 'exercise', skippable: false, summary: '概括', reason: '', marks: [] });
  assert.deepEqual(r.results.p2.marks, [{ n: 1, type: 'claim', level: 2 }]);
  assert.deepEqual(r.results.p3, { label: 'filler', skippable: true, summary: '概括', reason: '过渡', marks: [] });
});

// ---------- sectionTop ----------

// 列出的两个小节：S1 含 p1、p2、p3，S2 含 p4
const SECTIONS = [
  { id: 'p1', ids: ['p1', 'p2', 'p3'] },
  { id: 'p4', ids: ['p4'] },
];

test('配置：每节最多保留 2 条小节重点', () => {
  assert.equal(LIMITS.sectionTops, 2);
});

test('validateSectionTop：返回 [{ section, id, n }]，section 是这一句所属小节的 id，保持出现的先后', () => {
  assert.deepEqual(
    validateSectionTop([{ id: 'p4', n: 2 }, { id: 'p2', n: 1 }, { id: 'p3', n: 5 }], SECTIONS),
    [
      { section: 'p4', id: 'p4', n: 2 },
      { section: 'p1', id: 'p2', n: 1 },
      { section: 'p1', id: 'p3', n: 5 },
    ],
  );
  assert.deepEqual(validateSectionTop([], SECTIONS), []);
});

test('validateSectionTop：id 不属于列出的任何小节的丢弃，包括不是字符串的 id', () => {
  const got = validateSectionTop(
    [{ id: 'p9', n: 1 }, { id: 'p2', n: 1 }, { id: 2, n: 1 }, { id: null, n: 1 }, { n: 1 }, { id: '', n: 1 }, { id: ' p4 ', n: 3 }],
    SECTIONS,
  );
  assert.deepEqual(got, [
    { section: 'p1', id: 'p2', n: 1 },
    { section: 'p4', id: 'p4', n: 3 },
  ]);
  // 小节里没有段落、或者没有列出小节
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: 1 }], [{ id: 'p1', ids: [] }]), []);
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: 1 }], []), []);
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: 1 }], undefined), []);
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: 1 }], [null, { id: 'p1' }, { id: 'p1', ids: 'p1' }]), []);
});

test('validateSectionTop：n 必须是正整数，接受数字字符串，布尔、null、小数、0、负数、非数字都丢弃', () => {
  const bad = [0, -1, 1.5, '1.5', '-1', 'x', '', null, true, false, NaN, Infinity, [1], {}, undefined];
  assert.deepEqual(validateSectionTop(bad.map((n) => ({ id: 'p1', n })), SECTIONS), []);
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: '2' }, { id: 'p2', n: ' 3 ' }], SECTIONS).map((x) => x.n), [2, 3]);
});

test('validateSectionTop：同一个 (id, n) 去重，重复的不占名额', () => {
  assert.deepEqual(
    validateSectionTop([{ id: 'p1', n: 1 }, { id: 'p1', n: 1 }, { id: 'p1', n: '1' }, { id: 'p2', n: 4 }], SECTIONS),
    [
      { section: 'p1', id: 'p1', n: 1 },
      { section: 'p1', id: 'p2', n: 4 },
    ],
  );
  // 同一段的不同句子是不同的项
  assert.deepEqual(validateSectionTop([{ id: 'p1', n: 1 }, { id: 'p1', n: 2 }], SECTIONS).length, 2);
});

test('validateSectionTop：每节最多 2 条，多出的按出现顺序丢弃，各节分别计数', () => {
  const got = validateSectionTop(
    [
      { id: 'p1', n: 1 },
      { id: 'p2', n: 1 },
      { id: 'p3', n: 1 }, // 第 3 条，丢弃
      { id: 'p4', n: 1 },
      { id: 'p1', n: 9 }, // S1 已满，丢弃
      { id: 'p4', n: 2 },
      { id: 'p4', n: 3 }, // S2 已满，丢弃
    ],
    SECTIONS,
  );
  assert.deepEqual(got, [
    { section: 'p1', id: 'p1', n: 1 },
    { section: 'p1', id: 'p2', n: 1 },
    { section: 'p4', id: 'p4', n: 1 },
    { section: 'p4', id: 'p4', n: 2 },
  ]);
});

test('validateSectionTop：结构不对时返回空数组或丢弃那一项，不抛异常', () => {
  for (const bad of [undefined, null, 1, 'p1', true, {}, { id: 'p1', n: 1 }]) {
    assert.deepEqual(validateSectionTop(bad, SECTIONS), [], String(bad));
  }
  assert.deepEqual(validateSectionTop([null, 1, 'p1', [], [['p1', 1]], undefined, { id: 'p1', n: 1 }], SECTIONS), [
    { section: 'p1', id: 'p1', n: 1 },
  ]);
});

test('validateBatch：返回里带 sectionTop，按第五个参数列出的小节校验；没有传小节或模型没给时是空数组', () => {
  const value = {
    paragraphs: [item('p1'), item('p2')],
    sectionTop: [{ id: 'p2', n: 1 }, { id: 'p9', n: 1 }],
  };
  const r = validateBatch(value, ['p1', 'p2'], {}, [], SECTIONS);
  assert.deepEqual(r.sectionTop, [{ section: 'p1', id: 'p2', n: 1 }]);
  assert.deepEqual(validateBatch(value, ['p1', 'p2']).sectionTop, []);
  assert.deepEqual(validateBatch(value, ['p1', 'p2'], {}, [], []).sectionTop, []);
  assert.deepEqual(validateBatch({ paragraphs: [item('p1')] }, ['p1'], {}, [], SECTIONS).sectionTop, []);
  assert.deepEqual(validateBatch({ paragraphs: [item('p1')], sectionTop: 'p1' }, ['p1'], {}, [], SECTIONS).sectionTop, []);
  assert.deepEqual(validateBatch(null, ['p1'], {}, [], SECTIONS).sectionTop, []);
  // 原有的参数含义不变
  assert.deepEqual(r.results.p1.marks, []);
  assert.deepEqual(r.missing, []);
});

// ---------- keyPoints 的 ids ----------

// 本批每个段落都有有效结果（label 为 evidence），只看 keyPoints 的校验
function pointsOf(keyPoints, expected, known) {
  const paragraphs = Array.from(expected || []).map((id) => item(id));
  return validateBatch({ paragraphs, keyPoints }, expected, {}, known).keyPoints;
}

test('validateBatch：keyPoints 的 ids 只保留本批的 id 和 knownIds 里的，去重，保持先后', () => {
  const got = pointsOf(
    [
      { point: '甲', ids: ['p3', 'p1', 'p9', 'p3', 'p2'] }, // p9 不认识
      { point: '乙', ids: ['p1'] },
    ],
    ['p1', 'p2'],
    ['p3'],
  );
  assert.deepEqual(got, [
    { point: '甲', ids: ['p3', 'p1', 'p2'] },
    { point: '乙', ids: ['p1'] },
  ]);
  // knownIds 可以是 Set，也可以不传
  assert.deepEqual(pointsOf([{ point: '甲', ids: ['p3'] }], ['p1'], new Set(['p3'])), [{ point: '甲', ids: ['p3'] }]);
  assert.deepEqual(pointsOf([{ point: '甲', ids: ['p3', 'p1'] }], ['p1'], undefined), [{ point: '甲', ids: ['p1'] }]);
});

test('validateBatch：keyPoints 的 ids 过滤后为空时，记在本批第一个段落上', () => {
  const expected = ['p10', 'p20'];
  const got = pointsOf(
    [
      { point: '全是错的', ids: ['p99', 'x'] },
      { point: '没有 ids 字段' },
      { point: 'ids 不是数组', ids: 'p20' },
      { point: 'ids 是空数组', ids: [] },
      { point: 'ids 里不是字符串', ids: [20, null, true, {}] },
      { point: '旧格式也一样' },
    ],
    expected,
    [],
  );
  assert.deepEqual(
    got.map((k) => k.ids),
    [['p10'], ['p10'], ['p10'], ['p10'], ['p10'], ['p10']],
  );
  // 旧数据里的字符串
  assert.deepEqual(pointsOf(['旧格式的字符串'], expected, []), [{ point: '旧格式的字符串', ids: ['p10'] }]);
  // 有 knownIds 但都不在其中时同样兜底；兜底的数组不是共享的
  const two = pointsOf([{ point: 'a' }, { point: 'b' }], expected, ['p1']);
  two[0].ids.push('p20');
  assert.deepEqual(two[1].ids, ['p10']);
});

test('validateBatch：keyPoints 的 point 截断到 60 个字，先 trim', () => {
  const got = pointsOf([{ point: '  ' + '字'.repeat(70) + '  ', ids: ['p1'] }, { point: '😀'.repeat(61), ids: ['p1'] }], ['p1'], []);
  assert.equal(Array.from(got[0].point).length, 60);
  assert.equal(Array.from(got[1].point).length, 60);
  assert.ok(!got[1].point.includes('�'));
});

test('validateBatch：keyPoints 不是数组时为空数组，不抛异常', () => {
  for (const bad of [undefined, null, 'x', 5, { point: 'a' }]) {
    assert.deepEqual(pointsOf(bad, ['p1'], []), [], String(bad));
  }
});

// 本批发送 p1（正文）、p2（练习题）、p3（练习题）、p4（正文），返回里把 p2、p3 标成 exercise
function exerciseBatch(keyPoints, { expected = ['p1', 'p2', 'p3', 'p4'], labels = { p2: 'exercise', p3: 'exercise' }, known = [], prior } = {}) {
  const paragraphs = expected.map((id) => item(id, { label: labels[id] || 'evidence' }));
  return validateBatch({ paragraphs, keyPoints }, expected, {}, known, [], prior).keyPoints;
}

test('validateBatch：要点的 ids 过滤后不为空时去掉练习题段落，去掉后为空的整条丢弃，其余保持原样', () => {
  const got = exerciseBatch([
    { point: '只出自练习题', ids: ['p2'] },
    { point: '两个练习题', ids: ['p3', 'p2'] },
    { point: '正文和练习题都有', ids: ['p2', 'p4', 'p3', 'p1'] },
    { point: '只出自正文', ids: ['p4'] },
  ]);
  assert.deepEqual(got, [
    { point: '正文和练习题都有', ids: ['p4', 'p1'] },
    { point: '只出自正文', ids: ['p4'] },
  ]);
});

test('validateBatch：要点只出自练习题，但 ids 里还有不认识的 id：不认识的先被过滤，所以仍然整条丢弃', () => {
  assert.deepEqual(exerciseBatch([{ point: '甲', ids: ['p9', 'p2'] }]), []);
});

test('validateBatch：要点的 ids 过滤后为空时，记到本批第一个不是练习题的段落；本批全是练习题就丢弃', () => {
  // 本批第一个段落 p1 就是练习题：兜底改成 p3 之后第一个不是练习题的 p4
  const got = exerciseBatch(
    [
      { point: '全是错的 id', ids: ['p9'] },
      { point: '没有 ids' },
      '旧格式的字符串',
    ],
    { labels: { p1: 'exercise', p2: 'exercise', p3: 'exercise' } },
  );
  assert.deepEqual(got, [
    { point: '全是错的 id', ids: ['p4'] },
    { point: '没有 ids', ids: ['p4'] },
    { point: '旧格式的字符串', ids: ['p4'] },
  ]);
  // 第一个段落不是练习题时兜底不变（对照）
  assert.deepEqual(exerciseBatch([{ point: '没有 ids' }]), [{ point: '没有 ids', ids: ['p1'] }]);
  // 本批全是练习题：没有可兜底的段落，这几条要点丢弃；ids 有效但只出自练习题的也丢弃
  const allExercise = { labels: { p1: 'exercise', p2: 'exercise', p3: 'exercise', p4: 'exercise' } };
  assert.deepEqual(exerciseBatch([{ point: '甲' }, { point: '乙', ids: ['p9'] }, '丙', { point: '丁', ids: ['p1'] }], allExercise), []);
});

test('validateBatch：要点兜底不挂到小标题和校验失败的段落上，没有可挂的段落时丢弃', () => {
  // 本批是 [小标题"练习", 练习题, 练习题, 正文]：没有出处的要点挂到第一个正文 p4，不挂到小标题 p1
  assert.deepEqual(exerciseBatch([{ point: '没有 ids' }], { labels: { p1: 'heading', p2: 'exercise', p3: 'exercise' } }), [
    { point: '没有 ids', ids: ['p4'] },
  ]);
  // 本批是 [小标题, 练习题, 练习题, 练习题]：没有可挂的段落，丢弃
  assert.deepEqual(
    exerciseBatch([{ point: '没有 ids' }, '旧格式的字符串'], { labels: { p1: 'heading', p2: 'exercise', p3: 'exercise', p4: 'exercise' } }),
    [],
  );
  // 第一个段落校验失败（label 非法，没有结果）：跳过它，挂到下一个有结果的正文段落
  const expected = ['p1', 'p2'];
  const v = validateBatch(
    { paragraphs: [item('p1', { label: 'bogus' }), item('p2')], keyPoints: [{ point: '没有 ids' }] },
    expected,
    {},
    [],
  );
  assert.deepEqual(v.missing, ['p1']);
  assert.deepEqual(v.keyPoints, [{ point: '没有 ids', ids: ['p2'] }]);
  // 本批段落全部校验失败：没有可挂的段落，丢弃（这样的批次在 analyzer 里整批记失败，不会合并要点）
  assert.deepEqual(validateBatch({ paragraphs: [], keyPoints: [{ point: '甲' }] }, ['p1'], {}, []).keyPoints, []);
  // 有出处的要点不受影响：ids 指向小标题时照旧保留（只排除练习题）
  assert.deepEqual(exerciseBatch([{ point: '甲', ids: ['p1'] }], { labels: { p1: 'heading' } }), [{ point: '甲', ids: ['p1'] }]);
});

test('validateBatch：前面批次的练习题 id（第六个参数，数组或 Set）也被排除，本批和前面批次的练习题合在一起算', () => {
  const kp = [
    { point: '只引用前面的练习题', ids: ['p50'] },
    { point: '前面的练习题加本批正文', ids: ['p50', 'p1'] },
    { point: '引用前面的正文', ids: ['p60'] },
  ];
  for (const prior of [['p50'], new Set(['p50'])]) {
    assert.deepEqual(exerciseBatch(kp, { known: ['p50', 'p60'], prior }), [
      { point: '前面的练习题加本批正文', ids: ['p1'] },
      { point: '引用前面的正文', ids: ['p60'] },
    ]);
  }
  // 不传第六个参数时，前面批次的练习题照旧保留（只认得出本批的练习题）
  assert.equal(exerciseBatch(kp, { known: ['p50', 'p60'] }).length, 3);
  // 第六个参数不是数组也不是 Set 时当空处理，不抛异常
  for (const bad of [null, 'p50', 5, {}]) assert.equal(exerciseBatch(kp, { known: ['p50', 'p60'], prior: bad }).length, 3);
});

test('validateBatch：本批里被标成 exercise 的段落，模型 keyPoints 引用它时按练习题处理；没标 exercise 的段落不受影响', () => {
  // 对照：同样的要点，p2 不是 exercise 时保留
  assert.deepEqual(exerciseBatch([{ point: '甲', ids: ['p2'] }], { labels: {} }), [{ point: '甲', ids: ['p2'] }]);
  assert.deepEqual(exerciseBatch([{ point: '甲', ids: ['p2'] }]), []);
});

test('validateBatch：没有本批段落时没有兜底的 id，要点 ids 为空但仍然保留（不是整批练习题）', () => {
  assert.deepEqual(validateBatch({ paragraphs: [], keyPoints: [{ point: '甲' }] }, [], {}, [], [], ['p1']).keyPoints, [{ point: '甲', ids: [] }]);
});

test('validateChecklist：paragraphIds 去掉练习题段落后为空的整条丢弃，还有正文段落的保留并去掉练习题 id', () => {
  const r = validateChecklist(
    {
      overview: '概要',
      checklist: [
        { point: '只出自练习题', paragraphIds: ['p2', 'p3'] },
        { point: '混合', paragraphIds: ['p2', 'p1', 'p3'] },
        { point: '只出自正文', paragraphIds: ['p1'] },
        { point: '不认识的 id 加练习题', paragraphIds: ['p9', 'p2'] },
        { point: '模型本来就没给有效 id，照旧保留' },
        { point: '同上', paragraphIds: ['p9'] },
      ],
    },
    ['p1', 'p2', 'p3'],
    ['p2', 'p3'],
  );
  assert.equal(r.overview, '概要');
  assert.deepEqual(r.checklist, [
    { point: '混合', paragraphIds: ['p1'] },
    { point: '只出自正文', paragraphIds: ['p1'] },
    { point: '模型本来就没给有效 id，照旧保留', paragraphIds: [] },
    { point: '同上', paragraphIds: [] },
  ]);
  // exerciseIds 可以是 Set，也可以不传（不传时练习题照旧保留）
  const viaSet = validateChecklist({ checklist: [{ point: 'a', paragraphIds: ['p2'] }] }, ['p2'], new Set(['p2']));
  assert.deepEqual(viaSet.checklist, []);
  const none = validateChecklist({ checklist: [{ point: 'a', paragraphIds: ['p2'] }] }, ['p2']);
  assert.deepEqual(none.checklist, [{ point: 'a', paragraphIds: ['p2'] }]);
});

test('配置：章节清单最多保留 8 条', () => {
  assert.equal(LIMITS.checklistPoints, 8);
});

test('validateChecklist：最多保留 LIMITS.checklistPoints 条，丢弃的无效项（空 point、只出自练习题）不占名额', () => {
  const items = [
    { point: '', paragraphIds: ['p1'] },
    { point: '只出自练习题', paragraphIds: ['p2'] },
    ...Array.from({ length: 12 }, (_, i) => ({ point: `第${i + 1}条`, paragraphIds: ['p1'] })),
  ];
  const got = validateChecklist({ overview: 'x', checklist: items }, ['p1', 'p2'], ['p2']).checklist;
  assert.equal(got.length, 8);
  assert.deepEqual(
    got.map((k) => k.point),
    ['第1条', '第2条', '第3条', '第4条', '第5条', '第6条', '第7条', '第8条'],
  );
  // 刚好 8 条时全部保留
  assert.equal(validateChecklist({ checklist: items.slice(2, 10) }, ['p1']).checklist.length, 8);
});

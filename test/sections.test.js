import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sectionsOf, readySections, sectionTopStatus } from '../src/lib/sections.js';
import { ANALYZE } from '../src/lib/config.js';

// 构造段落。id 是 'p' + 序号，len 是正文字数。
function text(n, len = 100, extra = {}) {
  return { id: 'p' + n, kind: 'text', text: '字'.repeat(len), partialStart: false, partialEnd: false, ...extra };
}
function head(n, title) {
  return { id: 'h' + n, kind: 'heading', text: title, partialStart: false, partialEnd: false };
}
const done = (ids) => Object.fromEntries(ids.map((id) => [id, { picks: [], at: 1 }]));
const resultsOf = (...ids) => Object.fromEntries(ids.map((id) => [id, { label: 'evidence', skippable: false }]));

test('配置：小节字数上限 3000，每次请求最多列 4 节', () => {
  assert.equal(ANALYZE.sectionMaxChars, 3000);
  assert.equal(ANALYZE.maxSectionsPerBatch, 4);
});

// ---------- sectionsOf ----------

test('sectionsOf：按小标题切分，heading 是前面最近的小标题，id 是第一个正文段落的 id', () => {
  const list = [head(0, '第一节'), text(1), text(2), head(3, '第二节'), text(4), head(5, '第三节'), text(6), text(7)];
  assert.deepEqual(sectionsOf(list), [
    { id: 'p1', heading: '第一节', ids: ['p1', 'p2'], closedByHeading: true },
    { id: 'p4', heading: '第二节', ids: ['p4'], closedByHeading: true },
    { id: 'p6', heading: '第三节', ids: ['p6', 'p7'], closedByHeading: false },
  ]);
});

test('sectionsOf：小标题之前的正文自成一节，heading 为 null', () => {
  const list = [text(1), text(2), head(3, '第一节'), text(4)];
  assert.deepEqual(sectionsOf(list), [
    { id: 'p1', heading: null, ids: ['p1', 'p2'], closedByHeading: true },
    { id: 'p4', heading: '第一节', ids: ['p4'], closedByHeading: false },
  ]);
});

test('sectionsOf：连续的小标题只取最近的一个，没有正文的小标题不产生小节；空白标题当没有小标题', () => {
  const list = [head(0, '大标题'), head(1, '小标题'), text(2), head(3, '末尾的标题')];
  assert.deepEqual(sectionsOf(list), [{ id: 'p2', heading: '小标题', ids: ['p2'], closedByHeading: true }]);
  assert.deepEqual(sectionsOf([head(0, '  '), text(1)]), [{ id: 'p1', heading: null, ids: ['p1'], closedByHeading: false }]);
});

test('sectionsOf：正文累计字数达到上限时，在这个段落之后切开，新节沿用同一个小标题', () => {
  const list = [head(0, '长的一节'), text(1, 1200), text(2, 1200), text(3, 1200), text(4, 500), text(5, 100)];
  // 1200 + 1200 = 2400 < 3000，加上第三段达到 3600，切点在 p3 之后
  assert.deepEqual(sectionsOf(list, { maxChars: 3000 }), [
    { id: 'p1', heading: '长的一节', ids: ['p1', 'p2', 'p3'], closedByHeading: true },
    { id: 'p4', heading: '长的一节', ids: ['p4', 'p5'], closedByHeading: false },
  ]);
  // 刚好等于上限也切开
  assert.deepEqual(sectionsOf([text(1, 1500), text(2, 1500), text(3, 10)], { maxChars: 3000 }).map((s) => s.ids), [['p1', 'p2'], ['p3']]);
  // 单段就超过上限：它自己一节
  assert.deepEqual(sectionsOf([text(1, 5000), text(2, 10)], { maxChars: 3000 }).map((s) => s.ids), [['p1'], ['p2']]);
});

test('sectionsOf：字数切开的最后一节也算已经结束；累计字数在每个小标题处重新开始；默认上限取 ANALYZE.sectionMaxChars', () => {
  const list = [text(1, 2000), text(2, 2000)];
  assert.deepEqual(sectionsOf(list), [{ id: 'p1', heading: null, ids: ['p1', 'p2'], closedByHeading: true }]);
  const two = [text(1, 2000), head(2, 'A'), text(3, 2000), head(4, 'B'), text(5, 2000)];
  assert.deepEqual(sectionsOf(two).map((s) => s.ids), [['p1'], ['p3'], ['p5']]);
  // maxChars 不合法时用默认值
  assert.deepEqual(sectionsOf(list, { maxChars: 0 }).map((s) => s.ids), [['p1', 'p2']]);
  assert.deepEqual(sectionsOf(list, { maxChars: NaN }).map((s) => s.ids), [['p1', 'p2']]);
});

test('sectionsOf：空输入、只有小标题、畸形元素都不报错', () => {
  assert.deepEqual(sectionsOf([]), []);
  assert.deepEqual(sectionsOf(null), []);
  assert.deepEqual(sectionsOf(undefined), []);
  assert.deepEqual(sectionsOf([head(0, 'A'), head(1, 'B')]), []);
  assert.deepEqual(sectionsOf([null, { kind: 'image' }, text(1)]).map((s) => s.ids), [['p1']]);
  // 没有 text 字段的正文段落按 0 字算，仍然属于这一节
  assert.deepEqual(sectionsOf([{ id: 'p1', kind: 'text' }]).map((s) => s.ids), [['p1']]);
});

// ---------- readySections ----------

// 两节：A（p1、p2，被小标题结束）和 B（p4、p5，最后一节，没有结束）
const TWO = [head(0, 'A'), text(1), text(2), head(3, 'B'), text(4), text(5)];

test('readySections：已经结束的小节才可能 ready；最后一节要 chapterEnd 为 true', () => {
  const all = resultsOf('p1', 'p2', 'p4', 'p5');
  assert.deepEqual(readySections(TWO, { results: all }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { results: all, chapterEnd: false }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { results: all, chapterEnd: true }).map((s) => s.id), ['p1', 'p4']);
  // 返回的是 sectionsOf 的元素
  assert.deepEqual(readySections(TWO, { results: all })[0], { id: 'p1', heading: 'A', ids: ['p1', 'p2'], closedByHeading: true });
});

test('readySections：因字数切开的小节视为已经结束', () => {
  const list = [text(1, 2000), text(2, 2000), text(3, 100)];
  assert.deepEqual(readySections(list, { results: resultsOf('p1', 'p2', 'p3') }).map((s) => s.id), ['p1']);
});

test('readySections：每个正文段落都要有着落，缺一个就不 ready', () => {
  assert.deepEqual(readySections(TWO, { results: resultsOf('p1') }), []);
  assert.deepEqual(readySections(TWO, { results: resultsOf('p2') }), []);
  assert.deepEqual(readySections(TWO, { results: resultsOf('p1', 'p2') }).map((s) => s.id), ['p1']);
});

test('readySections：在 batchIds 里的段落算有着落，数组和 Set 都行', () => {
  assert.deepEqual(readySections(TWO, { results: resultsOf('p1'), batchIds: ['p2'] }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { batchIds: new Set(['p1', 'p2']) }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { batchIds: ['p1'] }), []);
});

test('readySections：partialStart 的段落永远不会分析，不拦着小节；至少要有一个能分析的段落', () => {
  const list = [head(0, 'A'), text(1, 100, { partialStart: true }), text(2), head(3, 'B'), text(4, 100, { partialStart: true })];
  // A：p1 永远不会分析，p2 有结果，ready
  assert.deepEqual(readySections(list, { results: resultsOf('p2') }).map((s) => s.id), ['p1']);
  // p2 没有着落时不 ready
  assert.deepEqual(readySections(list, { results: {} }), []);
  // B 整节都没法分析，即使 chapterEnd 也不 ready（第四条）
  assert.deepEqual(readySections(list, { results: resultsOf('p2'), chapterEnd: true }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections([head(0, 'A'), text(1, 100, { partialStart: true }), head(2, 'B'), text(3)], { results: {} }), []);
});

test('readySections：partialEnd 的段落没有结果、不在 batchIds 里时不算有着落', () => {
  const list = [head(0, 'A'), text(1), text(2, 100, { partialEnd: true })];
  const base = { results: resultsOf('p1'), chapterEnd: true };
  assert.deepEqual(readySections(list, base), []);
  assert.deepEqual(readySections(list, { ...base, batchIds: ['p2'] }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(list, { ...base, results: resultsOf('p1', 'p2') }).map((s) => s.id), ['p1']);
});

test('readySections：失败次数用完的段落永远不会分析，不拦着小节', () => {
  const opts = { results: resultsOf('p1'), maxFailures: 2 };
  assert.deepEqual(readySections(TWO, { ...opts, failures: { p2: 1 } }), []);
  assert.deepEqual(readySections(TWO, { ...opts, failures: { p2: 2 } }).map((s) => s.id), ['p1']);
  // 一节里没有一个能分析的段落：不 ready
  assert.deepEqual(readySections(TWO, { results: {}, failures: { p1: 2, p2: 3 }, maxFailures: 2 }), []);
  // 默认的 maxFailures 取 ANALYZE.maxFailures
  assert.deepEqual(readySections(TWO, { results: resultsOf('p1'), failures: { p2: ANALYZE.maxFailures } }).map((s) => s.id), ['p1']);
});

test('readySections：done 里的小节不再 ready，done 可以是 Set、数组或以小节 id 为键的对象', () => {
  const opts = { results: resultsOf('p1', 'p2', 'p4', 'p5'), chapterEnd: true };
  assert.deepEqual(readySections(TWO, { ...opts, done: new Set(['p1']) }).map((s) => s.id), ['p4']);
  assert.deepEqual(readySections(TWO, { ...opts, done: ['p4'] }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { ...opts, done: done(['p1', 'p4']) }), []);
});

test('readySections：空输入和缺省选项不报错', () => {
  assert.deepEqual(readySections([]), []);
  assert.deepEqual(readySections(null), []);
  assert.deepEqual(readySections(TWO), []);
  assert.deepEqual(readySections(TWO, { results: null, failures: null, done: null, batchIds: null }), []);
});

test('readySections：maxChars 传给 sectionsOf，切开后的每一节分别判断', () => {
  const list = [head(0, 'A'), text(1, 600), text(2, 600), text(3, 600)];
  // 上限 1000：p1、p2 一节（累计 1200 切开），p3 一节（最后一节，没有结束）
  const opts = { maxChars: 1000, results: resultsOf('p1', 'p2') };
  assert.deepEqual(readySections(list, opts).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(list, { ...opts, chapterEnd: true }), readySections(list, opts)); // p3 没有着落
  assert.deepEqual(readySections(list, { ...opts, batchIds: ['p3'], chapterEnd: true }).map((s) => s.id), ['p1', 'p3']);
});

// ---------- sectionTopStatus ----------

const TWO_A = { id: 'p1', heading: 'A', ids: ['p1', 'p2'], closedByHeading: true };

test('sectionTopStatus：有记录且标出了句子 -> marked，带句数；有记录但没有句子 -> none；记录优先于其他状态', () => {
  const sectionTops = { p1: { picks: [['p1', 1], ['p2', 2]], at: 1 }, p4: { picks: [], at: 1 } };
  assert.deepEqual(sectionTopStatus(TWO, 'p2', { sectionTops }), { section: TWO_A, kind: 'marked', count: 2, pct: 0 });
  assert.deepEqual(sectionTopStatus(TWO, 'p5', { sectionTops }).kind, 'none');
  // 记录里 picks 缺失或不是数组时按没有句子
  assert.equal(sectionTopStatus(TWO, 'p1', { sectionTops: { p1: {} } }).kind, 'none');
  // 有记录时，即使还在请求或者段落没分析完，也以记录为准
  assert.equal(sectionTopStatus(TWO, 'p1', { sectionTops, inflight: ['p1'] }).kind, 'marked');
});

test('sectionTopStatus：没有记录、正在请求 -> requesting（inflight 可以是 Set 或数组）', () => {
  assert.equal(sectionTopStatus(TWO, 'p1', { results: resultsOf('p1', 'p2'), inflight: new Set(['p1']) }).kind, 'requesting');
  assert.equal(sectionTopStatus(TWO, 'p1', { results: resultsOf('p1', 'p2'), inflight: ['p1'] }).kind, 'requesting');
  assert.equal(sectionTopStatus(TWO, 'p1', { results: resultsOf('p1', 'p2'), inflight: ['p4'] }).kind, 'ready');
});

test('sectionTopStatus：已结束但还有段落没分析 -> waiting，pct 是本节已分析段落的比例；段落都有着落 -> ready', () => {
  const w = sectionTopStatus(TWO, 'p1', { results: resultsOf('p1') });
  assert.deepEqual([w.kind, w.pct], ['waiting', 50]);
  assert.equal(sectionTopStatus(TWO, 'p1', {}).pct, 0);
  const r = sectionTopStatus(TWO, 'p1', { results: resultsOf('p1', 'p2') });
  assert.deepEqual([r.kind, r.pct], ['ready', 100]);
  // 永远不会分析的段落（失败次数用完）也算有着落，pct 仍按已分析的算
  const f = sectionTopStatus(TWO, 'p1', { results: resultsOf('p1'), failures: { p2: 2 } });
  assert.deepEqual([f.kind, f.pct], ['ready', 50]);
  // 三分之一取整
  const three = [head(0, 'A'), text(1), text(2), text(3), head(4, 'B'), text(5)];
  assert.equal(sectionTopStatus(three, 'p1', { results: resultsOf('p1') }).pct, 33);
});

test('sectionTopStatus：还没有结束 -> open；chapterEnd 为 true 时最后一节也算结束', () => {
  const o = sectionTopStatus(TWO, 'p5', { results: resultsOf('p4') });
  assert.deepEqual([o.kind, o.pct, o.section.id], ['open', 50, 'p4']);
  assert.equal(sectionTopStatus(TWO, 'p5', { results: resultsOf('p4'), chapterEnd: true }).kind, 'waiting');
  assert.equal(sectionTopStatus(TWO, 'p5', { results: resultsOf('p4', 'p5'), chapterEnd: true }).kind, 'ready');
});

test('sectionTopStatus：段落不在任何小节里（标题、不存在的 id、空输入）返回 null', () => {
  assert.equal(sectionTopStatus(TWO, 'h0'), null);
  assert.equal(sectionTopStatus(TWO, 'p999'), null);
  assert.equal(sectionTopStatus([], 'p1'), null);
  assert.equal(sectionTopStatus(null, 'p1'), null);
  assert.equal(sectionTopStatus(TWO, undefined), null);
});

test('sectionTopStatus：按字数切开的小节分别判断', () => {
  const list = [text(1, 2000), text(2, 2000), text(3, 100)];
  assert.equal(sectionTopStatus(list, 'p3', { results: resultsOf('p3') }).kind, 'open');
  assert.equal(sectionTopStatus(list, 'p2', { results: resultsOf('p1', 'p2') }).kind, 'ready');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sectionsOf, readySections, sectionTopStatus, coveredByResult } from '../src/lib/sections.js';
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
// 模型标成小标题的结果
const headingResult = { label: 'heading', skippable: false };
// 一个字号和正文一样、被分段当成正文的小标题（kind 为 text，文字是短短几个字）
const subhead = (n, title) => text(n, 0, { text: title });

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

test('sectionsOf：不传 results 时，kind 为 text 的小标题仍是正文，行为和以前完全一样', () => {
  const list = [head(0, '第一节'), text(1), subhead(2, '决策树'), text(3), head(4, '第二节'), text(5)];
  const plain = [
    { id: 'p1', heading: '第一节', ids: ['p1', 'p2', 'p3'], closedByHeading: true },
    { id: 'p5', heading: '第二节', ids: ['p5'], closedByHeading: false },
  ];
  assert.deepEqual(sectionsOf(list), plain);
  assert.deepEqual(sectionsOf(list, {}), plain);
  assert.deepEqual(sectionsOf(list, { results: undefined }), plain);
  assert.deepEqual(sectionsOf(list, { results: null }), plain);
  assert.deepEqual(sectionsOf(list, { results: {} }), plain);
  // 别的 label 的结果不影响划分
  assert.deepEqual(sectionsOf(list, { results: resultsOf('p1', 'p2', 'p3', 'p5') }), plain);
});

test('sectionsOf：结果是 heading 的 text 段落是小节边界，前后分成两节，后一节的 heading 是它的文字，它不在任何 ids 里', () => {
  const list = [head(0, '第一节'), text(1), subhead(2, '决策树'), text(3), text(4), head(5, '第二节'), text(6)];
  const results = { ...resultsOf('p1', 'p3', 'p4', 'p6'), p2: headingResult };
  assert.deepEqual(sectionsOf(list, { results }), [
    { id: 'p1', heading: '第一节', ids: ['p1'], closedByHeading: true },
    { id: 'p3', heading: '决策树', ids: ['p3', 'p4'], closedByHeading: true },
    { id: 'p6', heading: '第二节', ids: ['p6'], closedByHeading: false },
  ]);
  const all = sectionsOf(list, { results }).flatMap((s) => s.ids);
  assert.ok(!all.includes('p2'));
});

test('sectionsOf：小标题文字取 text 并去掉首尾空白；章首的小标题、连续的小标题、紧跟着章末的小标题都按普通小标题处理', () => {
  const list = [subhead(1, '\u3000\u3000开头的小标题 '), text(2), subhead(3, '甲'), subhead(4, '乙'), text(5), subhead(6, '末尾')];
  const results = { ...resultsOf('p2', 'p5'), p1: headingResult, p3: headingResult, p4: headingResult, p6: headingResult };
  assert.deepEqual(sectionsOf(list, { results }), [
    { id: 'p2', heading: '开头的小标题', ids: ['p2'], closedByHeading: true },
    { id: 'p5', heading: '乙', ids: ['p5'], closedByHeading: true },
  ]);
  // 空白的小标题和 kind 为 heading 的空白标题一样，当没有小标题
  assert.deepEqual(sectionsOf([subhead(1, '  '), text(2)], { results: { p1: headingResult } }), [
    { id: 'p2', heading: null, ids: ['p2'], closedByHeading: false },
  ]);
});

test('sectionsOf：认出的小标题让累计字数重新开始；结果只对 kind 为 text 的段落生效，对 heading 段落没有影响', () => {
  const list = [text(1, 2000), subhead(2, '换一节'), text(3, 2000), text(4, 2000)];
  const results = { p2: headingResult };
  // p1 和 p3 各 2000 字，没有这个小标题的话 p1、p2 累计 2002，p3 之后才超过 3000；有了它，p3 从 0 开始数
  assert.deepEqual(sectionsOf(list, { results, maxChars: 3000 }).map((s) => s.ids), [['p1'], ['p3', 'p4']]);
  // 结果里写了 heading 的 id 如果本来就是 kind 为 heading 的段落，结果照旧
  assert.deepEqual(sectionsOf([head(0, 'A'), text(1)], { results: { h0: headingResult } }), [
    { id: 'p1', heading: 'A', ids: ['p1'], closedByHeading: false },
  ]);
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

// 带偏移的段落：p2 落在 p1 的结果范围里面，是当初页不全时切出来的碎片（v0.25）
const ranged = (n, start, end) => text(n, 100, { start, end });
const COVER = [head(0, 'A'), ranged(1, 100, 400), ranged(2, 300, 400), head(3, 'B'), ranged(4, 500, 600)];

test('coveredByResult：段落被一条起点更靠前的结果完全盖住才算；部分重叠、起点相同、缺偏移都不算', () => {
  const results = { p1: { start: 100, end: 400 } };
  assert.equal(coveredByResult({ start: 300, end: 400 }, results), true);
  assert.equal(coveredByResult({ start: 300, end: 350 }, results), true);
  assert.equal(coveredByResult({ start: 300, end: 450 }, results), false); // 终点在外面
  assert.equal(coveredByResult({ start: 100, end: 300 }, results), false); // 起点相同，就是它自己
  assert.equal(coveredByResult({ start: 50, end: 90 }, results), false);
  assert.equal(coveredByResult({ start: 300 }, results), false);
  assert.equal(coveredByResult({ start: 300, end: 400 }, { bad: { start: 'x', end: 400 }, nil: null }), false);
  assert.equal(coveredByResult(null, results), false);
  assert.equal(coveredByResult({ start: 300, end: 400 }, null), false);
});

test('readySections、sectionTopStatus：被更前面的结果盖住的段落永远不会分析，算有着落', () => {
  const results = { p1: { start: 100, end: 400, label: 'evidence', skippable: false } };
  assert.deepEqual(readySections(COVER, { results }).map((s) => s.id), ['p1']);
  assert.equal(sectionTopStatus(COVER, 'p1', { results }).kind, 'ready');
  // 盖不住时照常等它分析
  const short = { p1: { start: 100, end: 350, label: 'evidence', skippable: false } };
  assert.deepEqual(readySections(COVER, { results: short }), []);
  assert.equal(sectionTopStatus(COVER, 'p1', { results: short }).kind, 'waiting');
});

test('readySections：done 里的小节不再 ready，done 可以是 Set、数组或以小节 id 为键的对象', () => {
  const opts = { results: resultsOf('p1', 'p2', 'p4', 'p5'), chapterEnd: true };
  assert.deepEqual(readySections(TWO, { ...opts, done: new Set(['p1']) }).map((s) => s.id), ['p4']);
  assert.deepEqual(readySections(TWO, { ...opts, done: ['p4'] }).map((s) => s.id), ['p1']);
  assert.deepEqual(readySections(TWO, { ...opts, done: done(['p1', 'p4']) }), []);
});

test('readySections：结果是 heading 的 text 段落是小节边界，不进任何小节，也不拦着前后两节 ready', () => {
  // 没有它的结果时它是正文：A、它和 p3 同在一节，它没有着落，整节不 ready
  const list = [head(0, 'A'), text(1), subhead(2, '决策树'), text(3), head(4, 'B'), text(5)];
  assert.deepEqual(readySections(list, { results: resultsOf('p1', 'p3') }), []);
  // 有了 heading 的结果：A 的 p1 一节、决策树的 p3 一节，都已经结束、都有着落
  const results = { ...resultsOf('p1', 'p3'), p2: headingResult };
  assert.deepEqual(readySections(list, { results }), [
    { id: 'p1', heading: 'A', ids: ['p1'], closedByHeading: true },
    { id: 'p3', heading: '决策树', ids: ['p3'], closedByHeading: true },
  ]);
  // 小标题后面的正文 p3 还没有着落时，只拦着它自己那一节，前面的 A 照常 ready
  assert.deepEqual(readySections(list, { results: { ...resultsOf('p1'), p2: headingResult } }).map((s) => s.id), ['p1']);
  // 已处理的小节（done）按小节 id 排除，认出的小标题不改变其他小节
  assert.deepEqual(readySections(list, { results, done: ['p1'] }).map((s) => s.id), ['p3']);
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

test('sectionTopStatus：结果是 heading 的 text 段落把小节切开：标题后面的段落属于新的一节，标题自己不在任何小节里', () => {
  const list = [head(0, 'A'), text(1), subhead(2, '决策树'), text(3), text(4), head(5, 'B'), text(6)];
  const results = { ...resultsOf('p1', 'p3'), p2: headingResult };
  const before = sectionTopStatus(list, 'p1', { results });
  assert.deepEqual([before.section.ids, before.kind], [['p1'], 'ready']);
  const after = sectionTopStatus(list, 'p4', { results });
  assert.deepEqual(after.section, { id: 'p3', heading: '决策树', ids: ['p3', 'p4'], closedByHeading: true });
  assert.deepEqual([after.kind, after.pct], ['waiting', 50]);
  assert.equal(sectionTopStatus(list, 'p2', { results }), null);
  // 记录按新小节的 id 查
  assert.equal(sectionTopStatus(list, 'p4', { results, sectionTops: { p3: { picks: [['p3', 1]], at: 1 } } }).kind, 'marked');
  // 不传 results 时按以前的划分：p1 到 p4 是一节
  assert.deepEqual(sectionTopStatus(list, 'p4', {}).section.ids, ['p1', 'p2', 'p3', 'p4']);
});

test('sectionTopStatus：按字数切开的小节分别判断', () => {
  const list = [text(1, 2000), text(2, 2000), text(3, 100)];
  assert.equal(sectionTopStatus(list, 'p3', { results: resultsOf('p3') }).kind, 'open');
  assert.equal(sectionTopStatus(list, 'p2', { results: resultsOf('p1', 'p2') }).kind, 'ready');
});

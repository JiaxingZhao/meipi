import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chapterComparator,
  orderLoadedPages,
  lastLoadedPageId,
  heldIds,
  pagesOf,
  refillDecision,
  recheckAfterRun,
} from '../src/lib/refill.js';
import { compareChapters, staticPagesByChapter } from '../src/lib/points.js';

const S1 = 'Section1.xhtml';
const S2 = 'Section2.xhtml';
const S10 = 'Section10.xhtml';

// 页 id：<章节id>-<起始偏移>-<页底像素>，第 i 页的偏移和页底都随 i 增大
const page = (ch, i) => `${ch}-${i * 100}-${i * 1000}`;
const pages = (ch, from, to) => Array.from({ length: to - from + 1 }, (_, k) => page(ch, from + k));

// ---------- chapterComparator ----------

test('chapterComparator：两章都在页码表里时按表里的先后，不看章节 id 里的数字', () => {
  const table = staticPagesByChapter([
    { cid: S10, pageNum: 1, startOffset: 0, endOffset: 100 },
    { cid: S2, pageNum: 2, startOffset: 0, endOffset: 100 },
    { cid: S1, pageNum: 3, startOffset: 0, endOffset: -1 },
  ]);
  const cmp = chapterComparator(table);
  assert.ok(cmp(S10, S2) < 0); // 按数字 10 排在 2 后面，表里是 10 在前
  assert.ok(cmp(S2, S10) > 0);
  assert.ok(cmp(S2, S1) < 0);
  assert.equal(cmp(S2, S2), 0);
  assert.deepEqual([S1, S2, S10].sort(cmp), [S10, S2, S1]);
});

test('chapterComparator：没有页码表（null、不是 Map）时全部退回 compareChapters', () => {
  for (const table of [null, undefined, {}, []]) {
    const cmp = chapterComparator(table);
    assert.ok(cmp(S2, S10) < 0);
    assert.ok(cmp(S10, S2) > 0);
    assert.equal(cmp(S1, S1), 0);
    assert.deepEqual([S10, S1, S2].sort(cmp), [S1, S2, S10]);
  }
  // 空表也一样：两章都不在表里
  assert.ok(chapterComparator(new Map())(S2, S10) < 0);
});

test('chapterComparator：只有一边在表里时退回 compareChapters', () => {
  const table = staticPagesByChapter([
    { cid: S10, pageNum: 1, startOffset: 0, endOffset: 100 },
    { cid: S2, pageNum: 2, startOffset: 0, endOffset: 100 },
  ]);
  const cmp = chapterComparator(table);
  // S1 不在表里：和 S2、S10 都按数字比，即使表里 S10 排在 S2 前面
  assert.equal(Math.sign(cmp(S1, S2)), Math.sign(compareChapters(S1, S2)));
  assert.equal(Math.sign(cmp(S10, S1)), Math.sign(compareChapters(S10, S1)));
  assert.ok(cmp(S1, S10) < 0);
  assert.ok(cmp(S10, S1) > 0);
});

// ---------- orderLoadedPages ----------

test('orderLoadedPages：跨章按章排，同一章内按起始偏移再按页底像素', () => {
  const byChapter = new Map([
    [S2, [page(S2, 2), page(S2, 1)]],
    [S1, [`${S1}-500-3000`, `${S1}-100-2000`, `${S1}-100-1000`]],
  ]);
  assert.deepEqual(orderLoadedPages(byChapter, compareChapters), [
    `${S1}-100-1000`,
    `${S1}-100-2000`,
    `${S1}-500-3000`,
    page(S2, 1),
    page(S2, 2),
  ]);
});

test('orderLoadedPages：章的先后由传入的 compare 决定', () => {
  const byChapter = new Map([
    [S2, [page(S2, 1)]],
    [S10, [page(S10, 1)]],
  ]);
  assert.deepEqual(orderLoadedPages(byChapter, compareChapters), [page(S2, 1), page(S10, 1)]);
  const table = staticPagesByChapter([
    { cid: S10, pageNum: 1, startOffset: 0, endOffset: 100 },
    { cid: S2, pageNum: 2, startOffset: 0, endOffset: 100 },
  ]);
  assert.deepEqual(orderLoadedPages(byChapter, chapterComparator(table)), [page(S10, 1), page(S2, 1)]);
});

test('orderLoadedPages：解析不了的页 id 丢掉，重复的只留一个，空输入返回空数组', () => {
  const byChapter = new Map([
    [S1, [page(S1, 2), 'garbage', page(S1, 1), page(S1, 2), 42, null]],
    [S2, [page(S1, 1)]], // 同一页 id 出现在两个章的列表里
    ['bad', 'not-an-array'],
  ]);
  assert.deepEqual(orderLoadedPages(byChapter, compareChapters), [page(S1, 1), page(S1, 2)]);
  assert.deepEqual(orderLoadedPages(new Map(), compareChapters), []);
  assert.deepEqual(orderLoadedPages(null, compareChapters), []);
});

// ---------- lastLoadedPageId、heldIds、pagesOf ----------

function para(id, pageIds, extra = {}) {
  return { id, kind: 'text', pageIds, ...extra };
}

test('lastLoadedPageId：最后一个 pageIds 非空的段落的最后一个页 id；没有返回 null', () => {
  const list = [para('p1', ['a']), para('p2', ['a', 'b']), para('p3', ['b', 'c']), para('p4', [])];
  assert.equal(lastLoadedPageId(list), 'c'); // p4 没有页，取 p3 的最后一个
  assert.equal(lastLoadedPageId([para('p1', [])]), null);
  assert.equal(lastLoadedPageId([]), null);
  assert.equal(lastLoadedPageId(null), null);
  assert.equal(lastLoadedPageId([{ id: 'p1', kind: 'heading' }]), null); // 没有 pageIds 字段
});

test('heldIds：最后一页上、又不在可见页上的候选段落留后', () => {
  const list = [para('p1', ['a']), para('p2', ['b']), para('p3', ['c']), para('p4', ['c']), para('p5', ['b', 'c'])];
  const candidates = list;
  assert.deepEqual([...heldIds(list, candidates, ['a'])].sort(), ['p3', 'p4', 'p5']);
  // 只有候选里的段落才会留后：p3 已经有结果、不在候选里
  assert.deepEqual([...heldIds(list, list.filter((p) => p.id !== 'p3'), ['a'])].sort(), ['p4', 'p5']);
});

test('heldIds：不碰可见页：最后一页就是可见页时什么都不留；跨页的段落只要有一页是可见页就不留', () => {
  const list = [para('p1', ['a']), para('p2', ['b']), para('p3', ['b', 'c']), para('p4', ['c'])];
  assert.equal(heldIds(list, list, ['c']).size, 0); // 最后一页 c 是可见页
  assert.deepEqual([...heldIds(list, list, ['b'])].sort(), ['p4']); // p3 跨 b、c，b 可见，不留
  assert.deepEqual([...heldIds(list, list, [])].sort(), ['p3', 'p4']); // 没有可见页信息
  assert.deepEqual([...heldIds(list, list, null)].sort(), ['p3', 'p4']);
});

test('heldIds：本章没有已加载的页（last 为 null）时返回空 Set；候选为空也是', () => {
  const none = [para('p1', []), { id: 'p2', kind: 'heading' }];
  const r = heldIds(none, none, ['a']);
  assert.ok(r instanceof Set);
  assert.equal(r.size, 0);
  assert.equal(heldIds([para('p1', ['a'])], [], []).size, 0);
  assert.equal(heldIds([para('p1', ['a'])], null, []).size, 0);
});

test('pagesOf：这些段落的 pageIds 的并集', () => {
  const r = pagesOf([para('p1', ['a', 'b']), para('p2', ['b', 'c']), { id: 'p3', kind: 'heading' }, null]);
  assert.ok(r instanceof Set);
  assert.deepEqual([...r].sort(), ['a', 'b', 'c']);
  assert.equal(pagesOf([]).size, 0);
  assert.equal(pagesOf(null).size, 0);
});

// ---------- refillDecision ----------

// 本章 10 页，可见 P3、P4，后面 6 页（P5 到 P10），每页 400 字；目标 2 屏且 1000 字
const P = pages(S1, 1, 10);
const order = P;
const visible = [P[2], P[3]];
const CHARS = new Map(P.map((id) => [id, 400]));
const sets = ({ free = [], held = [], blocked = [] } = {}) => ({
  freePageIds: new Set(free),
  heldPageIds: new Set(held),
  blockedPageIds: new Set(blocked),
});
const decide = (pagesBy = {}, extra = {}) =>
  refillDecision({
    order,
    visiblePageIds: visible,
    ...sets(pagesBy),
    pageChars: CHARS,
    targetScreens: 2,
    targetChars: 1000,
    ...extra,
  });
const pick = (d) => ({ analyze: d.analyze, reason: d.reason, hold: d.hold, holding: d.holding, leadPages: d.leadPages, leadChars: d.leadChars });

test('refillDecision：可见页里有可发的段落：马上分析，原因 visible，不管后面的余量多充足', () => {
  const d = decide({ free: [P[3], P[9]] });
  assert.equal(d.analyze, true);
  assert.equal(d.reason, 'visible');
  assert.deepEqual(d.chapters, [S1]);
  assert.equal(d.ahead, 6);
  assert.equal(d.screen, 2);
  assert.equal(d.leadPages, 5);
  assert.equal(decide({ free: [P[2]] }).reason, 'visible');
});

test('refillDecision：判断的顺序是 idle、visible、force、short、wait', () => {
  assert.equal(decide({}, { force: true }).reason, 'idle'); // idle 排在 force 前面
  assert.equal(decide({ free: [P[2], P[5]] }, { force: true }).reason, 'visible'); // visible 排在 force 前面
  assert.equal(decide({ free: [P[9]] }, { force: true }).reason, 'force'); // 余量够时 force 也触发
  assert.equal(decide({ free: [P[5]] }).reason, 'short');
  assert.equal(decide({ free: [P[9]] }).reason, 'wait');
});

test('refillDecision：余量是从 ahead 开头起连续分析好的页，要同时够 2 屏（这里 4 页）和 1000 字', () => {
  // P9 有没分析的段落：余量 P5 到 P8 共 4 页 1600 字，够了，等待；不触发时仍然给出 chapters（调试信息用）
  const wait = decide({ free: [P[8]] });
  assert.deepEqual(pick(wait), { analyze: false, reason: 'wait', hold: true, holding: false, leadPages: 4, leadChars: 1600 });
  assert.deepEqual(wait.chapters, [S1]);
  assert.equal(wait.targetScreens, 2);
  assert.equal(wait.targetChars, 1000);
  // P8 有没分析的段落：余量只有 3 页，不够 2 屏，补齐
  const short = decide({ free: [P[7], P[9]] });
  assert.deepEqual(pick(short), { analyze: true, reason: 'short', hold: true, holding: false, leadPages: 3, leadChars: 1200 });
  assert.deepEqual(short.chapters, [S1]);
  // 只看连续的一段：后面还有很多分析好的页也不算
  assert.equal(decide({ free: [P[4]] }).leadPages, 0);
  assert.equal(decide({ free: [P[4]] }).reason, 'short');
});

test('refillDecision：图片多的页字少，屏数够了字数不够也要补齐', () => {
  const chars = new Map(CHARS);
  for (const id of [P[4], P[5], P[6], P[7]]) chars.set(id, 50); // P5 到 P8 几乎只有图片
  const d = decide({ free: [P[8]] }, { pageChars: chars });
  assert.deepEqual(pick(d), { analyze: true, reason: 'short', hold: true, holding: false, leadPages: 4, leadChars: 200 });
  // 字数表里没有的页按 0 字算；pageChars 也可以是普通对象
  const sparse = decide({ free: [P[9]] }, { pageChars: { [P[4]]: 600 } });
  assert.equal(sparse.leadChars, 600);
  assert.equal(sparse.reason, 'short');
  const enough = decide({ free: [P[9]] }, { pageChars: { [P[4]]: 600, [P[5]]: 600 } });
  assert.equal(enough.leadChars, 1200);
  assert.equal(enough.reason, 'wait');
});

test('refillDecision：一屏有几页看可见页里在 order 里的数量，2 屏的页数跟着变', () => {
  // 一屏 1 页：目标 2 页。可见 P3，ahead P4 到 P10。P6 没分析：余量 P4、P5 共 2 页 800 字，字数不够
  const one = decide({ free: [P[5]] }, { visiblePageIds: [P[2]] });
  assert.equal(one.screen, 1);
  assert.equal(one.ahead, 7);
  assert.equal(one.leadPages, 2);
  assert.equal(one.reason, 'short');
  const wide = decide({ free: [P[5]] }, { visiblePageIds: [P[2]], pageChars: new Map(P.map((id) => [id, 600])) });
  assert.equal(wide.reason, 'wait');
  // 不在 order 里的可见页不算
  assert.equal(decide({ free: [P[5]] }, { visiblePageIds: [P[2], 'ghost'] }).screen, 1);
  // 一屏 3 页：目标 6 页，后面只加载了 5 页，永远不够，有可发的就补
  const three = decide({ free: [P[9]] }, { visiblePageIds: [P[2], P[3], P[4]] });
  assert.equal(three.screen, 3);
  assert.equal(three.ahead, 5);
  assert.equal(three.leadPages, 4);
  assert.equal(three.reason, 'short');
});

test('refillDecision：余量不够但没有可发的段落（只剩半截结尾）：idle，不分析，避免一轮接一轮地空跑', () => {
  const d = decide({ blocked: [P[4]] });
  assert.deepEqual(pick(d), { analyze: false, reason: 'idle', hold: true, holding: false, leadPages: 0, leadChars: 0 });
  assert.deepEqual(d.chapters, []);
  assert.equal(decide({ blocked: [P[4]] }, { force: true }).analyze, false);
  // 半截结尾挡住余量，后面有可发的：补齐，只发可发的那一章
  const next = decide({ blocked: [P[4]], free: [P[9]] });
  assert.equal(next.reason, 'short');
  assert.deepEqual(next.chapters, [S1]);
  // 可见页上只有半截结尾：不算 visible
  assert.equal(decide({ blocked: [P[3]] }).reason, 'idle');
});

test('refillDecision：当前屏后面只加载了 1 页、正好是留后的那一页：这一次不留，马上分析', () => {
  const o = P.slice(0, 5); // 已加载 P1 到 P5，可见 P3、P4，ahead 只有 P5
  const d = decide({ held: [P[4]] }, { order: o });
  assert.deepEqual(pick(d), { analyze: true, reason: 'short', hold: false, holding: false, leadPages: 0, leadChars: 0 });
  assert.deepEqual(d.chapters, [S1]);
  assert.equal(d.ahead, 1);
  // 最后一页上还有半截结尾：留后的段落照样不留，半截结尾等后面加载
  const withTail = decide({ held: [P[4]], blocked: [P[4]] }, { order: o });
  assert.equal(withTail.analyze, true);
  assert.equal(withTail.hold, false);
});

test('refillDecision：阅读器加载得多、留后之后余量仍然够时照常留后', () => {
  // P10 留后，P7 可发：发完 P7 之后余量是 P5 到 P9 共 5 页 2000 字，够，留后；现在的余量只有 2 页，补齐
  const d = decide({ free: [P[6]], held: [P[9]] });
  assert.deepEqual(pick(d), { analyze: true, reason: 'short', hold: true, holding: true, leadPages: 2, leadChars: 800 });
  assert.deepEqual(d.chapters, [S1]);
  // 留后段落跨两页（P9、P10）：发完 P6 之后余量 P5 到 P8 共 4 页，仍然够
  assert.equal(decide({ free: [P[5]], held: [P[8], P[9]] }).hold, true);
  // 只剩留后的页没分析，余量已经够：没有可发的，idle
  const calm = decide({ held: [P[9]] });
  assert.deepEqual(pick(calm), { analyze: false, reason: 'idle', hold: true, holding: true, leadPages: 5, leadChars: 2000 });
  // 留后的页离得近（P7）：留下之后余量只有 2 页，不留，连同它一起分析
  const near = decide({ held: [P[6]] });
  assert.equal(near.hold, false);
  assert.equal(near.holding, false);
  assert.equal(near.reason, 'short');
  assert.deepEqual(near.chapters, [S1]);
});

test('refillDecision：上一章（排在可见页之前）的页不参与，也不进 chapters', () => {
  const o = [...pages(S1, 1, 3), ...pages(S2, 1, 5)];
  const vis = [page(S2, 1), page(S2, 2)];
  const run = (by, extra) => decide(by, { order: o, visiblePageIds: vis, pageChars: new Map(o.map((id) => [id, 400])), ...extra });
  const idle = run({ free: [page(S1, 1), page(S1, 3)] }, { force: true });
  assert.equal(idle.analyze, false);
  assert.equal(idle.reason, 'idle');
  assert.deepEqual(idle.chapters, []);
  // 上一章和本章后面都有没分析的页：chapters 里只有本章。余量 S2 的第 3、4 页，不够 2 屏
  const d = run({ free: [page(S1, 2), page(S2, 5)] });
  assert.equal(d.ahead, 3);
  assert.equal(d.leadPages, 2);
  assert.equal(d.reason, 'short');
  assert.deepEqual(d.chapters, [S2]);
});

test('refillDecision：下一章的页算进 ahead 和余量，有可发的进 chapters，按书序', () => {
  const o = [...pages(S1, 1, 4), ...pages(S2, 1, 2)];
  const vis = [page(S1, 3), page(S1, 4)];
  const run = (by) => decide(by, { order: o, visiblePageIds: vis, pageChars: new Map(o.map((id) => [id, 400])) });
  const d = run({ free: [page(S2, 1)] });
  assert.equal(d.ahead, 2);
  assert.equal(d.leadPages, 0);
  assert.equal(d.reason, 'short');
  assert.deepEqual(d.chapters, [S2]);
  const both = run({ free: [page(S2, 2), page(S1, 4)] });
  assert.equal(both.reason, 'visible');
  assert.deepEqual(both.chapters, [S1, S2]);
});

test('refillDecision：位置未知（可见页为空，或一页都不在 order 里）：留后照常，有可发的就分析，数字都是 0', () => {
  const o = [...pages(S1, 1, 2), ...pages(S2, 1, 2)];
  for (const vis of [[], null, undefined, ['ghost'], [page(S1, 99)]]) {
    const d = decide({ free: [page(S2, 2), page(S1, 1), page(S2, 1)], held: [page(S2, 2)] }, { order: o, visiblePageIds: vis });
    assert.equal(d.analyze, true);
    assert.equal(d.reason, 'no-position');
    assert.equal(d.hold, true);
    assert.equal(d.holding, true);
    assert.deepEqual(d.chapters, [S1, S2]); // 按 order 的先后，去重
    assert.deepEqual([d.ahead, d.leadPages, d.leadChars, d.screen], [0, 0, 0, 0]);
  }
  // 只有留后的页、或者可发的页不在 order 里：不分析
  for (const by of [{ held: [page(S1, 2)] }, { free: ['ghost'] }, {}]) {
    const none = decide(by, { order: o, visiblePageIds: [], force: true });
    assert.equal(none.analyze, false);
    assert.equal(none.reason, 'no-position');
    assert.deepEqual(none.chapters, []);
  }
});

test('refillDecision：页集合可以是数组；不在 order 里的页不影响判断；目标不是正数时按 0', () => {
  const d = refillDecision({
    order,
    visiblePageIds: visible,
    freePageIds: [P[5], 'ghost'],
    heldPageIds: null,
    blockedPageIds: undefined,
    pageChars: CHARS,
    targetScreens: 2,
    targetChars: 1000,
  });
  assert.equal(d.reason, 'short');
  assert.equal(d.leadPages, 1);
  assert.deepEqual(d.chapters, [S1]);
  assert.equal(decide({ free: ['ghost'] }).reason, 'idle');
  // 目标为 0：余量总是够
  const zero = decide({ free: [P[4]] }, { targetScreens: 'x', targetChars: -5 });
  assert.equal(zero.targetScreens, 0);
  assert.equal(zero.targetChars, 0);
  assert.equal(zero.reason, 'wait');
});

test('recheckAfterRun：一轮正常结束才再判断，出错结束或没有结果时不判断', () => {
  assert.equal(recheckAfterRun({ runs: 1, error: null }), true);
  assert.equal(recheckAfterRun({ runs: 2 }), true);
  assert.equal(recheckAfterRun({ runs: 1, error: '接口返回 401' }), false);
  assert.equal(recheckAfterRun(null), false);
  assert.equal(recheckAfterRun(undefined), false);
  assert.equal(recheckAfterRun('ok'), false);
});

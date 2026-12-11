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

// 本章 10 页，可见 P3、P4，后面 6 页（P5 到 P10）
const P = pages(S1, 1, 10);
const order = P;
const visible = [P[2], P[3]];
const decide = (pending, extra = {}) =>
  refillDecision({ order, visiblePageIds: visible, pendingPageIds: new Set(pending), ratio: 0.5, ...extra });

test('refillDecision：可见页里有待分析的页：马上分析，原因 visible', () => {
  const d = decide([P[3], P[8]]);
  assert.equal(d.analyze, true);
  assert.equal(d.reason, 'visible');
  assert.deepEqual(d.chapters, [S1]);
  assert.equal(d.ahead, 6);
  assert.equal(d.screen, 2);
  // 可见页上有待分析的，不管后面的余量多充足
  assert.equal(decide([P[2]]).reason, 'visible');
});

test('refillDecision：判断的顺序是 idle、visible、force、low、next-screen、wait', () => {
  // visible 排在 force 和 low 前面
  assert.equal(decide([P[2], P[5], P[6], P[7]], { force: true }).reason, 'visible');
  // force 排在 low 前面
  assert.equal(decide([P[7], P[8], P[9]], { force: true }).reason, 'force');
  // low 排在 next-screen 前面：P5 待分析（contiguous 为 0），同时已分析的页只有 3 个
  const d = decide([P[4], P[5], P[6]]);
  assert.equal(d.covered, 3);
  assert.equal(d.contiguous, 0);
  assert.equal(d.reason, 'low');
  // idle 排在 force 前面
  assert.equal(decide([], { force: true }).reason, 'idle');
});

test('refillDecision：ahead 为空（可见页就是已加载的最后几页）：可见页没有待分析时 idle，有时 visible', () => {
  const tail = [P[8], P[9]];
  const run = (pending, extra) =>
    refillDecision({ order, visiblePageIds: tail, pendingPageIds: new Set(pending), ratio: 0.5, ...extra });
  const idle = run([]);
  assert.deepEqual(
    { analyze: idle.analyze, reason: idle.reason, ahead: idle.ahead, covered: idle.covered, contiguous: idle.contiguous, threshold: idle.threshold, screen: idle.screen },
    { analyze: false, reason: 'idle', ahead: 0, covered: 0, contiguous: 0, threshold: 0, screen: 2 },
  );
  assert.deepEqual(idle.chapters, []);
  assert.equal(run([], { force: true }).analyze, false);
  // 可见页前面的页有待分析：它们在读者后面，不参与
  assert.equal(run([P[0], P[5]]).reason, 'idle');
  const d = run([P[9]]);
  assert.equal(d.analyze, true);
  assert.equal(d.reason, 'visible');
  assert.deepEqual(d.chapters, [S1]);
});

test('refillDecision：ahead 为 6 页时，已分析 3 页触发（low），已分析 4 页不触发（wait）', () => {
  // 待分析的页放在 ahead 的末尾，前面 screen 页都已分析，next-screen 不会介入
  const low = decide([P[7], P[8], P[9]]);
  assert.deepEqual(
    { analyze: low.analyze, reason: low.reason, ahead: low.ahead, covered: low.covered, contiguous: low.contiguous, threshold: low.threshold, screen: low.screen },
    { analyze: true, reason: 'low', ahead: 6, covered: 3, contiguous: 3, threshold: 3, screen: 2 },
  );
  assert.deepEqual(low.chapters, [S1]);

  const wait = decide([P[8], P[9]]);
  assert.deepEqual(
    { analyze: wait.analyze, reason: wait.reason, ahead: wait.ahead, covered: wait.covered, contiguous: wait.contiguous, threshold: wait.threshold, screen: wait.screen },
    { analyze: false, reason: 'wait', ahead: 6, covered: 4, contiguous: 4, threshold: 3, screen: 2 },
  );
  // 不触发时仍然给出 chapters（调试信息用）
  assert.deepEqual(wait.chapters, [S1]);
});

test('refillDecision：threshold 是 ahead 页数乘比例向下取整', () => {
  // ahead 5 页：floor(0.5 * 5) = 2。待分析的页放在末尾
  const run = (pending) =>
    refillDecision({ order: P.slice(0, 9), visiblePageIds: visible, pendingPageIds: new Set(pending), ratio: 0.5 });
  const a = run([P[6], P[7], P[8]]);
  assert.equal(a.ahead, 5);
  assert.equal(a.threshold, 2);
  assert.equal(a.covered, 2);
  assert.equal(a.reason, 'low');
  const b = run([P[7], P[8]]);
  assert.equal(b.covered, 3);
  assert.equal(b.reason, 'wait');
  // 比例为 0 时，ahead 里一页都没分析好才算余量不足；这里下一屏有待分析的页，走 next-screen
  const c = refillDecision({ order, visiblePageIds: visible, pendingPageIds: new Set([P[4], P[9]]), ratio: 0 });
  assert.equal(c.threshold, 0);
  assert.equal(c.reason, 'next-screen');
});

test('refillDecision：紧挨着的下一屏里有待分析的页（比如上次失败的段落）：next-screen', () => {
  // 只有 P5 待分析：已分析的页有 5 个，不低；但下一屏的第一页没分析
  const d = decide([P[4]]);
  assert.equal(d.analyze, true);
  assert.equal(d.reason, 'next-screen');
  assert.equal(d.covered, 5);
  assert.equal(d.contiguous, 0);
  assert.deepEqual(d.chapters, [S1]);
  // 下一屏的第二页没分析：contiguous 为 1，小于一屏 2 页，也触发
  assert.equal(decide([P[5]]).reason, 'next-screen');
  // 下一屏整屏（P5、P6）都已分析：contiguous 等于 screen，不触发
  const e = decide([P[6]]);
  assert.equal(e.contiguous, 2);
  assert.equal(e.analyze, false);
  assert.equal(e.reason, 'wait');
});

test('refillDecision：一屏有几页（screen）看可见页里在 order 里的数量，至少 1', () => {
  // 一屏 1 页：可见 P3，ahead 是 P4 到 P10 共 7 页。P5 待分析，P4 已分析，contiguous 为 1，够一屏
  const one = refillDecision({ order, visiblePageIds: [P[2]], pendingPageIds: new Set([P[4]]), ratio: 0.5 });
  assert.equal(one.screen, 1);
  assert.equal(one.ahead, 7);
  assert.equal(one.contiguous, 1);
  assert.equal(one.reason, 'wait');
  // 不在 order 里的可见页不算
  const ghost = refillDecision({ order, visiblePageIds: [P[2], 'ghost'], pendingPageIds: new Set([P[4]]), ratio: 0.5 });
  assert.equal(ghost.screen, 1);
  assert.equal(ghost.reason, 'wait');
  // 一屏 2 页：可见 P3、P4，ahead 是 P5 到 P10。P6 待分析，contiguous 为 1，不够一屏
  const two = refillDecision({ order, visiblePageIds: [P[2], P[3]], pendingPageIds: new Set([P[5]]), ratio: 0.5 });
  assert.equal(two.screen, 2);
  assert.equal(two.contiguous, 1);
  assert.equal(two.reason, 'next-screen');
});

test('refillDecision：上一章（排在可见页之前）的待分析页不触发，也不进 chapters', () => {
  const o = [...pages(S1, 1, 3), ...pages(S2, 1, 5)];
  const vis = [page(S2, 1), page(S2, 2)];
  const run = (pending, extra) =>
    refillDecision({ order: o, visiblePageIds: vis, pendingPageIds: new Set(pending), ratio: 0.5, ...extra });
  // 只有上一章的页待分析：没有可发的，force 也不触发
  const idle = run([page(S1, 1), page(S1, 3)], { force: true });
  assert.equal(idle.analyze, false);
  assert.equal(idle.reason, 'idle');
  assert.deepEqual(idle.chapters, []);
  // 上一章和本章后面都有待分析的页：chapters 里只有本章。ahead 3 页，已分析 1 页，threshold 1
  const d = run([page(S1, 2), page(S2, 5), page(S2, 4)]);
  assert.equal(d.ahead, 3);
  assert.equal(d.covered, 1);
  assert.equal(d.reason, 'low');
  assert.deepEqual(d.chapters, [S2]);
});

test('refillDecision：下一章的页算进 ahead，待分析时进 chapters，按书序', () => {
  const o = [...pages(S1, 1, 4), ...pages(S2, 1, 2)];
  const vis = [page(S1, 3), page(S1, 4)];
  const run = (pending, extra) =>
    refillDecision({ order: o, visiblePageIds: vis, pendingPageIds: new Set(pending), ratio: 0.5, ...extra });
  // ahead 是下一章的两页，一页没分析：已分析 1 页不超过 threshold 1，触发
  const d = run([page(S2, 1)]);
  assert.equal(d.ahead, 2);
  assert.equal(d.covered, 1);
  assert.equal(d.threshold, 1);
  assert.equal(d.reason, 'low');
  assert.deepEqual(d.chapters, [S2]);
  // 可见页和下一章都有待分析的页：两章都在，本章在前
  const both = run([page(S2, 2), page(S1, 4)]);
  assert.equal(both.reason, 'visible');
  assert.deepEqual(both.chapters, [S1, S2]);
});

test('refillDecision：force：余量够时也触发，原因 force；没有待分析的页时 force 也不触发', () => {
  const pending = [P[9]]; // 只有最后一页待分析，已分析 5 页、连续 5 页
  const calm = decide(pending);
  assert.equal(calm.analyze, false);
  assert.equal(calm.reason, 'wait');
  const forced = decide(pending, { force: true });
  assert.equal(forced.analyze, true);
  assert.equal(forced.reason, 'force');
  assert.deepEqual(forced.chapters, [S1]);
  // 没有待分析的页：可见页上也没有
  const idle = decide([], { force: true });
  assert.equal(idle.analyze, false);
  assert.equal(idle.reason, 'idle');
  assert.deepEqual(idle.chapters, []);
});

test('refillDecision：位置未知（可见页为空，或一页都不在 order 里）：退回旧做法，有待分析的页就分析，数字都是 0', () => {
  const o = [...pages(S1, 1, 2), ...pages(S2, 1, 2)];
  for (const vis of [[], null, undefined, ['ghost'], [page(S1, 99)]]) {
    const d = refillDecision({
      order: o,
      visiblePageIds: vis,
      pendingPageIds: new Set([page(S2, 2), page(S1, 1), page(S2, 1)]),
      ratio: 0.5,
    });
    assert.equal(d.analyze, true);
    assert.equal(d.reason, 'no-position');
    assert.deepEqual(d.chapters, [S1, S2]); // 按 order 的先后，去重
    assert.deepEqual([d.ahead, d.covered, d.contiguous, d.threshold, d.screen], [0, 0, 0, 0, 0]);
  }
  const none = refillDecision({ order: o, visiblePageIds: [], pendingPageIds: new Set(), ratio: 0.5, force: true });
  assert.equal(none.analyze, false);
  assert.equal(none.reason, 'no-position');
  assert.deepEqual(none.chapters, []);
});

test('refillDecision：pendingPageIds 可以是数组；不在 order 里的待分析页不影响判断', () => {
  const d = refillDecision({ order, visiblePageIds: visible, pendingPageIds: [P[7], P[8], P[9], 'ghost'], ratio: 0.5 });
  assert.equal(d.reason, 'low');
  assert.equal(d.covered, 3);
  assert.deepEqual(d.chapters, [S1]);
  const only = refillDecision({ order, visiblePageIds: visible, pendingPageIds: new Set(['ghost']), ratio: 0.5 });
  assert.equal(only.reason, 'idle');
  assert.deepEqual(only.chapters, []);
});

test('recheckAfterRun：一轮正常结束才再判断，出错结束或没有结果时不判断', () => {
  assert.equal(recheckAfterRun({ runs: 1, error: null }), true);
  assert.equal(recheckAfterRun({ runs: 2 }), true);
  assert.equal(recheckAfterRun({ runs: 1, error: '接口返回 401' }), false);
  assert.equal(recheckAfterRun(null), false);
  assert.equal(recheckAfterRun(undefined), false);
  assert.equal(recheckAfterRun('ok'), false);
});

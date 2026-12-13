import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTraceLog, visibleProgress, flipStats, formatTrace, clockText, dateTimeText, redactSecrets } from '../src/lib/trace.js';

// 时间用本地时间的构造函数，格式化出来的 HH:MM:SS 不随机器的时区变。
const T0 = new Date(2026, 11, 13, 9, 30, 5, 123).getTime();
const at = (sec) => T0 + Math.round(sec * 1000);

function clock(start = T0) {
  let t = start;
  const fn = () => t;
  fn.set = (v) => {
    t = v;
  };
  return fn;
}

// ---------- 环形缓冲 ----------

test('createTraceLog：记下时间、类型和字段，list 返回副本', () => {
  const now = clock(T0);
  const log = createTraceLog({ now });
  assert.deepEqual(log.list(), []);
  now.set(T0 + 10);
  const e = log.add('flip', { seq: 1, pageIds: ['a'] });
  assert.deepEqual(e, { at: T0 + 10, type: 'flip', seq: 1, pageIds: ['a'] });
  now.set(T0 + 20);
  log.add('ready'); // 没有字段
  log.add('action', null); // 字段不是对象时当作没有
  assert.deepEqual(log.list().map((x) => [x.at, x.type]), [[T0 + 10, 'flip'], [T0 + 20, 'ready'], [T0 + 20, 'action']]);
  const copy = log.list();
  copy.pop();
  assert.equal(log.list().length, 3);
});

test('createTraceLog：超过上限丢掉最旧的，dropped 记丢了几条；默认上限 300', () => {
  const log = createTraceLog({ max: 3 });
  for (let i = 1; i <= 5; i++) log.add('x', { i });
  assert.deepEqual(log.list().map((x) => x.i), [3, 4, 5]);
  assert.equal(log.dropped(), 2);
  log.add('x', { i: 6 });
  assert.deepEqual(log.list().map((x) => x.i), [4, 5, 6]);
  assert.equal(log.dropped(), 3);

  const big = createTraceLog();
  for (let i = 0; i < 305; i++) big.add('x', { i });
  assert.equal(big.list().length, 300);
  assert.equal(big.list()[0].i, 5);
  assert.equal(big.dropped(), 5);
});

test('createTraceLog：clear 清空记录，丢弃计数和起始时间重置；max 不合法时用 300', () => {
  const now = clock(T0);
  const log = createTraceLog({ max: 2, now });
  assert.equal(log.since(), T0);
  for (let i = 0; i < 4; i++) log.add('x');
  assert.equal(log.dropped(), 2);
  now.set(T0 + 5000);
  log.clear();
  assert.deepEqual(log.list(), []);
  assert.equal(log.dropped(), 0);
  assert.equal(log.since(), T0 + 5000);
  log.add('x');
  assert.equal(log.list().length, 1);

  for (const bad of [0, -1, 1.5, NaN, '5']) {
    const l = createTraceLog({ max: bad });
    for (let i = 0; i < 301; i++) l.add('x');
    assert.equal(l.list().length, 300, String(bad));
  }
});

test('createTraceLog：连续相同的操作合并成一条，记次数和最后一次的时间', () => {
  const now = clock(T0);
  const log = createTraceLog({ now });
  log.add('action', { name: '拿不到快照', detail: '切换标签页；不是得到页' });
  now.set(T0 + 1000);
  log.add('action', { name: '拿不到快照', detail: '切换标签页；不是得到页' });
  now.set(T0 + 3000);
  const e = log.add('action', { name: '拿不到快照', detail: '切换标签页；不是得到页' });
  assert.deepEqual(e, { at: T0, type: 'action', name: '拿不到快照', detail: '切换标签页；不是得到页', repeat: 3, lastAt: T0 + 3000 });
  assert.deepEqual(log.list(), [e]);
  assert.equal(log.dropped(), 0);
});

test('createTraceLog：错误也合并；字段不同、类型不同、隔着别的事件都不合并', () => {
  const log = createTraceLog();
  log.add('error', { chapterId: 'c1', text: '超时' });
  log.add('error', { chapterId: 'c1', text: '超时' });
  log.add('error', { chapterId: 'c2', text: '超时' }); // 章不同
  log.add('action', { name: '拿不到快照', detail: 'a' });
  log.add('action', { name: '拿不到快照', detail: 'b' }); // detail 不同
  log.add('action', { name: '拿不到快照' }); // 少一个字段
  log.add('action', { name: '拿不到快照', detail: 'b' }); // 和上上条相同，但隔着一条
  assert.deepEqual(
    log.list().map((x) => [x.type, x.chapterId || x.detail || '-', x.repeat || 1]),
    [['error', 'c1', 2], ['error', 'c2', 1], ['action', 'a', 1], ['action', 'b', 1], ['action', '-', 1], ['action', 'b', 1]],
  );
});

test('createTraceLog：翻页、页加载这类事件字段相同也不合并；调用方传的 repeat、lastAt 不算数', () => {
  const log = createTraceLog();
  log.add('pages', { chapterId: 'c', count: 2 });
  log.add('pages', { chapterId: 'c', count: 2 });
  log.add('x');
  log.add('x');
  assert.equal(log.list().length, 4);

  const l2 = createTraceLog();
  const first = l2.add('action', { name: 'n', repeat: 5, lastAt: 1 });
  assert.equal(first.repeat, undefined);
  assert.equal(first.lastAt, undefined);
  assert.equal(l2.add('action', { name: 'n', repeat: 9 }).repeat, 2);
});

test('createTraceLog：合并时换成新对象，之前 list() 拿到的记录不变；合并不占上限', () => {
  const log = createTraceLog({ max: 2 });
  log.add('action', { name: 'a' });
  const before = log.list();
  log.add('action', { name: 'a' });
  assert.equal(before[0].repeat, undefined);
  assert.equal(log.list()[0].repeat, 2);
  for (let i = 0; i < 10; i++) log.add('action', { name: 'a' });
  assert.equal(log.list().length, 1);
  assert.equal(log.list()[0].repeat, 12);
  assert.equal(log.dropped(), 0);
  log.add('action', { name: 'b' });
  log.add('action', { name: 'c' }); // 第三条才挤掉最旧的那条合并记录
  assert.deepEqual(log.list().map((x) => x.name), ['b', 'c']);
  assert.equal(log.dropped(), 1);
});

test('createTraceLog：tally 不同也算同一件事，合并后按 tally 分别计数，按第一次出现的先后排', () => {
  const now = clock(T0);
  const log = createTraceLog({ now });
  const fail = (tally) => log.add('action', { name: '拿不到快照', detail: '不是得到的页面；Receiving end does not exist.', tally });
  const single = fail('切换标签页');
  assert.equal(single.tally, '切换标签页');
  assert.equal(single.tallies, undefined);
  // 实际浏览别的网站时：切换标签页和页面加载完成交替出现
  for (const [i, t] of ['页面加载完成', '切换标签页', '页面加载完成', '页面加载完成', '切换标签页'].entries()) {
    now.set(T0 + (i + 1) * 1000);
    fail(t);
  }
  const [e] = log.list();
  assert.equal(log.list().length, 1);
  assert.equal(e.repeat, 6);
  assert.equal(e.lastAt, T0 + 5000);
  assert.equal(e.tally, undefined);
  assert.deepEqual(e.tallies, [['切换标签页', 3], ['页面加载完成', 3]]);
  // 错误文字不同时不合并
  log.add('action', { name: '拿不到快照', detail: '不是得到的页面；内容脚本没有返回数据', tally: '切换标签页' });
  assert.equal(log.list().length, 2);
});

test('createTraceLog：合并的几次有的带 tally 有的不带，不带的记在"未注明"下；都不带时没有 tallies；空白 tally 当作没有', () => {
  const log = createTraceLog();
  log.add('action', { name: 'a' });
  log.add('action', { name: 'a' });
  log.add('action', { name: 'a', tally: '切换标签页' });
  log.add('action', { name: 'a', tally: '  ' });
  assert.deepEqual(log.list()[0].tallies, [['未注明', 3], ['切换标签页', 1]]);
  assert.equal(log.list()[0].repeat, 4);

  const l2 = createTraceLog();
  l2.add('error', { chapterId: 'c', text: '超时' });
  l2.add('error', { chapterId: 'c', text: '超时' });
  assert.equal(l2.list()[0].tallies, undefined);
  const blank = l2.add('error', { chapterId: 'd', text: '超时', tally: ' ' });
  assert.equal(blank.tally, undefined);
  const trimmed = l2.add('action', { name: 'x', tally: ' 打开侧边栏 ', tallies: [['伪造', 9]] }); // 调用方传的 tallies 不算数
  assert.equal(trimmed.tally, '打开侧边栏');
  assert.equal(trimmed.tallies, undefined);
  // 翻页这类不合并的事件带 tally 也只是原样记下
  const p1 = l2.add('pages', { chapterId: 'c', tally: 't' });
  l2.add('pages', { chapterId: 'c', tally: 't' });
  assert.equal(p1.tally, 't');
  assert.equal(l2.list().length, 5); // 合并的错误 c、错误 d、操作 x、两条页加载
});

// ---------- visibleProgress ----------

// 5 个段落：标题、三个正文、一个半截结尾。页：A 上有 h 和 p1，B 上有 p2 和 p3，C 上有 p4。
const P = (id, pageIds, extra = {}) => ({ id, kind: 'text', pageIds, ...extra });
const PARAS = [
  { id: 'h', kind: 'heading', pageIds: ['A'] },
  P('p1', ['A']),
  P('p2', ['A', 'B']),
  P('p3', ['B']),
  P('p4', ['C'], { partialEnd: true }),
];
const pick = (...ids) => PARAS.filter((p) => ids.includes(p.id));

test('visibleProgress：没有可见页（或可见页上没有段落）时全是 0', () => {
  const none = { paragraphs: 0, pending: 0, queued: 0, blocked: 0 };
  assert.deepEqual(visibleProgress(PARAS, pick('p1'), pick('p1'), new Set(), []), none);
  assert.deepEqual(visibleProgress(PARAS, pick('p1'), pick('p1'), new Set(), new Set()), none);
  assert.deepEqual(visibleProgress(PARAS, pick('p1'), pick('p1'), new Set(), ['Z']), none);
  assert.deepEqual(visibleProgress([], [], [], new Set(), ['A']), none);
  assert.deepEqual(visibleProgress(null, null, null, null, null), none);
});

test('visibleProgress：可见页上的段落全分析好：pending 为 0；段落和可见页有交集就算，标题不算', () => {
  // 可见页 A：p1、p2（p2 跨 A 和 B）；标题 h 不算
  assert.deepEqual(visibleProgress(PARAS, [], [], new Set(), ['A']), { paragraphs: 2, pending: 0, queued: 0, blocked: 0 });
  // 只看 B：p2（跨页）和 p3
  assert.deepEqual(visibleProgress(PARAS, [], [], new Set(), new Set(['B'])), { paragraphs: 2, pending: 0, queued: 0, blocked: 0 });
  // 可见页是 A 和 B：每个段落只数一次
  assert.equal(visibleProgress(PARAS, [], [], new Set(), ['A', 'B']).paragraphs, 3);
});

test('visibleProgress：还没分析的段落算 pending，只有可见页上的才算', () => {
  const open = pick('p1', 'p3', 'p4');
  const send = pick('p1', 'p3');
  // 可见页 A：p1 没分析，p2 分析好了；p3、p4 不在可见页上
  assert.deepEqual(visibleProgress(PARAS, open, send, new Set(), ['A']), { paragraphs: 2, pending: 1, queued: 0, blocked: 0 });
});

test('visibleProgress：已经排上或正在请求的算 queued，只数还没分析的', () => {
  const open = pick('p1', 'p2');
  const send = pick('p1', 'p2');
  const queued = new Set(['p1', 'p3', 'p4']); // p3 排上了但已经分析好（不在 open 里），一轮结束前还留在 queued 里
  assert.deepEqual(visibleProgress(PARAS, open, send, queued, ['A', 'B']), { paragraphs: 3, pending: 2, queued: 1, blocked: 0 });
  // queued 也可以是数组
  assert.equal(visibleProgress(PARAS, open, send, ['p1', 'p2'], ['A']).queued, 2);
});

test('visibleProgress：半截结尾现在发不了的算 blocked，已经排上的（章节切换时的一轮）不算', () => {
  const open = pick('p3', 'p4');
  const send = pick('p3'); // p4 是半截结尾，不在 send 里
  assert.deepEqual(visibleProgress(PARAS, open, send, new Set(), ['B', 'C']), { paragraphs: 3, pending: 2, queued: 0, blocked: 1 });
  // 这一轮包含半截结尾（includeTrailing），p4 已经排上
  assert.deepEqual(visibleProgress(PARAS, open, send, new Set(['p3', 'p4']), ['B', 'C']), { paragraphs: 3, pending: 2, queued: 2, blocked: 0 });
});

test('visibleProgress：没有 pageIds 的段落和不认识的字段不报错', () => {
  const paras = [{ id: 'a', kind: 'text' }, { id: 'b', kind: 'text', pageIds: 'A' }, null, P('c', ['A'])];
  assert.deepEqual(visibleProgress(paras, [paras[3]], [], new Set(), ['A']), { paragraphs: 1, pending: 1, queued: 0, blocked: 1 });
});

// ---------- flipStats ----------

const flip = (seq, sec, extra = {}) => ({ at: at(sec), type: 'flip', seq, ready: false, known: true, ...extra });
const ready = (seq, sec, ms) => ({ at: at(sec), type: 'ready', seq, ms });

test('flipStats：没有翻页', () => {
  const s = flipStats([], at(100));
  assert.equal(s.flips, 0);
  assert.equal(s.avgSeconds, null);
  assert.equal(s.maxSeconds, null);
  assert.equal(s.waitingSeconds, null);
  // 其他事件不算；不是数组也不报错
  assert.equal(flipStats([{ at: 1, type: 'refill' }], at(100)).flips, 0);
  assert.equal(flipStats(null, 1).flips, 0);
});

test('flipStats：翻到时已经分析好', () => {
  const s = flipStats([flip(1, 0, { ready: true }), flip(2, 3, { ready: true })], at(100));
  assert.deepEqual([s.flips, s.readyAtFlip, s.notReadyAtFlip, s.becameReady, s.abandoned, s.stillWaiting], [2, 2, 0, 0, 0, 0]);
});

test('flipStats：翻到时没分析好、后来分析好了：平均和最长秒数', () => {
  const entries = [
    flip(1, 0),
    ready(1, 4, 4000),
    flip(2, 10),
    ready(2, 22, 12000),
    flip(3, 30, { ready: true }),
  ];
  const s = flipStats(entries, at(100));
  assert.deepEqual([s.flips, s.readyAtFlip, s.notReadyAtFlip, s.becameReady], [3, 1, 2, 2]);
  assert.equal(s.avgSeconds, 8);
  assert.equal(s.maxSeconds, 12);
  assert.deepEqual([s.abandoned, s.stillWaiting, s.waitingSeconds], [0, 0, null]);
});

test('flipStats：没分析好又翻走了；日志里最后一次翻页到现在还没分析好，记已经等了几秒', () => {
  const entries = [
    flip(1, 0), // 没等到就又翻了
    flip(2, 5, { previousReady: false }),
    ready(2, 9, 4000),
    flip(3, 20), // 到现在还没好
  ];
  const s = flipStats(entries, at(27.5));
  assert.deepEqual([s.flips, s.notReadyAtFlip, s.becameReady, s.abandoned, s.stillWaiting], [3, 3, 1, 1, 1]);
  assert.equal(s.waitingSeconds, 7.5);
  assert.equal(s.avgSeconds, 4);
});

test('flipStats：按 seq 配对，对应的翻页已经不在日志里（被丢掉或清空过）的就绪事件不算', () => {
  const entries = [ready(1, 1, 500), flip(2, 5), ready(2, 8, 3000)];
  const s = flipStats(entries, at(100));
  assert.deepEqual([s.flips, s.becameReady, s.stillWaiting], [1, 1, 0]);
  assert.equal(s.avgSeconds, 3);
});

test('flipStats：就绪事件没有 ms 时用时间差；first 的位置不算翻页；翻到时页数据还没到的算没分析好并单独数', () => {
  const entries = [
    flip(1, 0, { first: true, ready: false, known: false }),
    flip(2, 5, { known: false, reason: 'pages' }),
    { at: at(7), type: 'ready', seq: 2 },
    flip(3, 10, { known: false, reason: 'session' }),
    flip(4, 12),
  ];
  const s = flipStats(entries, at(20));
  assert.equal(s.flips, 3);
  assert.equal(s.notReadyAtFlip, 3);
  assert.equal(s.noData, 2);
  assert.deepEqual([s.becameReady, s.abandoned, s.stillWaiting], [1, 1, 1]);
  assert.equal(s.avgSeconds, 2);
  assert.equal(s.waitingSeconds, 8);
});

test('flipStats：第一个位置之后没有别的翻页时，还没好的真实翻页算到现在没好；后面跟着第一个位置（换书）算没等到', () => {
  const s1 = flipStats([flip(1, 0), flip(2, 3, { first: true })], at(10));
  assert.deepEqual([s1.flips, s1.abandoned, s1.stillWaiting], [1, 1, 0]);
});

// ---------- 时间和文字 ----------

test('clockText、dateTimeText：本地时间，补零，毫秒三位', () => {
  assert.equal(clockText(new Date(2026, 0, 2, 3, 4, 5, 6).getTime()), '03:04:05.006');
  assert.equal(clockText(T0), '09:30:05.123');
  assert.equal(dateTimeText(new Date(2026, 0, 2, 3, 4, 5, 6).getTime()), '2026-01-02 03:04:05');
});

test('redactSecrets：替换 key 和 sk- 开头的串，太短的串不替换', () => {
  assert.equal(redactSecrets('Authorization: abc123456xyz 失败', ['abc123456xyz']), 'Authorization: [已隐藏] 失败');
  assert.equal(redactSecrets('Incorrect API key provided: sk-ab***wxyz.', []), 'Incorrect API key provided: [已隐藏].');
  assert.equal(redactSecrets('abc 与 abc', ['abc']), 'abc 与 abc'); // 不到 6 个字符
  assert.equal(redactSecrets('a.b+c 与 a.b+c-xx', ['a.b+c-xx', '', null]), 'a.b+c 与 [已隐藏]'); // 不当正则
  assert.equal(redactSecrets('没有 key', undefined), '没有 key');
});

// ---------- formatTrace ----------

const lines = (text) => text.split('\n');

test('formatTrace：header、统计、时间线的结构；每行是 时间、间隔、类型、内容；第一条间隔 0.0；没有记录时说明', () => {
  const entries = [
    { at: at(0), type: 'action', name: '立即分析' },
    { at: at(0.04), type: 'action', name: '高亮', detail: '开' },
    { at: at(12.34), type: 'error', chapterId: 'Section1.xhtml', text: '401 Authentication Fails' },
  ];
  const out = lines(formatTrace({ header: ['眉批调试日志', '插件版本：0.23.0'], entries, now: at(20) }));
  assert.deepEqual(out, [
    '眉批调试日志',
    '插件版本：0.23.0',
    '',
    '翻页 0 次（日志里没有翻页记录）',
    '',
    '时间线（从早到晚）：',
    '09:30:05.123  +0.0s  [操作] 立即分析',
    '09:30:05.163  +0.0s  [操作] 高亮：开',
    '09:30:17.463  +12.3s  [错误] 章 Section1.xhtml：401 Authentication Fails',
  ]);
  assert.deepEqual(lines(formatTrace({ header: ['h'], entries: [], now: at(1) })).slice(-2), ['时间线（从早到晚）：', '（没有记录）']);
  // 什么都不传也不报错
  assert.ok(formatTrace().includes('时间线（从早到晚）：'));
});

test('formatTrace：合并过的事件写连续几次和最后一次的时间，下一条的间隔从最后一次算起', () => {
  const entries = [
    { at: at(0), type: 'action', name: '拿不到快照', detail: '切换标签页', repeat: 4, lastAt: at(30) },
    { at: at(32.5), type: 'action', name: '读到书', detail: '书 key k' },
    { at: at(40), type: 'action', name: '高亮', detail: '开', repeat: 1, lastAt: at(40) }, // 只有一次时不写
  ];
  assert.deepEqual(lines(formatTrace({ entries, now: at(50) })).slice(-3), [
    '09:30:05.123  +0.0s  [操作] 拿不到快照：切换标签页（连续 4 次，最后一次 09:30:35.123）',
    '09:30:37.623  +2.5s  [操作] 读到书：书 key k',
    '09:30:45.123  +7.5s  [操作] 高亮：开',
  ]);
});

test('formatTrace：合并过的行尾接着写每类几次；没合并、带 tally 的写在括号里；从记录到整理成文字走一遍', () => {
  const now = clock(at(0));
  const log = createTraceLog({ now });
  const detail = '不是得到的页面；Receiving end does not exist.';
  log.add('action', { name: '拿不到快照', detail, tally: '打开侧边栏' });
  now.set(at(1));
  log.add('action', { name: '读到书', detail: '书 key k' });
  for (const [i, t] of ['切换标签页', '页面加载完成', '切换标签页'].entries()) {
    now.set(at(10 + i * 5));
    log.add('action', { name: '拿不到快照', detail, tally: t });
  }
  now.set(at(26));
  log.add('error', { chapterId: 'c', text: '超时' });
  now.set(at(27));
  log.add('error', { chapterId: 'c', text: '超时' }); // 都没带 tally，只写次数
  assert.deepEqual(lines(formatTrace({ entries: log.list(), now: at(30) })).slice(-4), [
    '09:30:05.123  +0.0s  [操作] 拿不到快照：不是得到的页面；Receiving end does not exist.（打开侧边栏）',
    '09:30:06.123  +1.0s  [操作] 读到书：书 key k',
    '09:30:15.123  +9.0s  [操作] 拿不到快照：不是得到的页面；Receiving end does not exist.（连续 3 次，最后一次 09:30:25.123；切换标签页 2 次，页面加载完成 1 次）',
    '09:30:31.123  +6.0s  [错误] 章 c：超时（连续 2 次，最后一次 09:30:32.123）', // 间隔从上一条的最后一次（09:30:25.123）算起
  ]);
});

test('formatTrace：统计句，和 flipStats 的结果对得上', () => {
  const entries = [
    flip(1, 0, { ready: true }),
    flip(2, 5),
    ready(2, 13, 8000),
    flip(3, 20),
    ready(3, 41, 21000),
    flip(4, 50),
    flip(5, 52, { previousReady: false }),
    flip(6, 60, { known: false, reason: 'pages' }),
  ];
  const text = formatTrace({ entries, now: at(70) });
  assert.ok(
    text.includes(
      '翻页 6 次：翻到时已分析好 1 次，没分析好 5 次' +
        '（其中 2 次之后分析好，平均 14.5 秒、最长 21.0 秒；2 次没等到就又翻走了；1 次到现在还没分析好（已等 10.0 秒）；1 次翻到时页数据或分析记录还没载入）',
    ),
    text,
  );
  // 全都已分析好时不写括号
  const all = formatTrace({ entries: [flip(1, 0, { ready: true })], now: at(1) });
  assert.ok(all.includes('翻页 1 次：翻到时已分析好 1 次，没分析好 0 次\n'), all);
  // 传了 stats 就用传进去的
  const given = formatTrace({ entries, stats: { flips: 0 }, now: at(70) });
  assert.ok(given.includes('翻页 0 次（日志里没有翻页记录）'));
});

test('formatTrace：长列表只写前几个和总数，一行不会特别长', () => {
  const pageIds = Array.from({ length: 9 }, (_, i) => `chapter04.xhtml-${356 + i}-0`);
  const paragraphIds = Array.from({ length: 12 }, (_, i) => `p${i * 100}`);
  const entries = [
    flip(1, 0, { chapters: ['chapter04.xhtml'], pageIds, paragraphs: 2, pending: 1, queued: 0, blocked: 0 }),
    {
      at: at(1),
      type: 'request-start',
      kind: 'batch',
      chapterId: 'chapter04.xhtml',
      paragraphIds,
      pageIds,
      chars: 1234,
      contextChars: 800,
      supplement: false,
      sections: 0,
      visiblePageCount: 2,
    },
  ];
  const out = lines(formatTrace({ entries, now: at(5) }));
  const flipLine = out.find((l) => l.includes('[翻页]'));
  assert.ok(flipLine.includes('可见页 chapter04.xhtml-356-0, chapter04.xhtml-357-0 … 共 9 页'), flipLine);
  assert.ok(!flipLine.includes('chapter04.xhtml-358-0'));
  const reqLine = out.find((l) => l.includes('[请求开始]'));
  assert.ok(reqLine.includes('12 段（p0, p100, p200 … 共 12 段），1234 字'), reqLine);
  assert.ok(reqLine.includes('涉及页 chapter04.xhtml-356-0, chapter04.xhtml-357-0 … 共 9 页'), reqLine);
  assert.ok(reqLine.length < 300, String(reqLine.length));
  // 不超过几个时全部写出来
  const few = formatTrace({ entries: [flip(1, 0, { chapters: ['c'], pageIds: ['a', 'b'] })], now: at(1) });
  assert.ok(few.includes('可见页 a, b；'));
});

test('formatTrace：一行里放不下的错误文字截短，换行合成空格；key 会被替换掉', () => {
  const entries = [
    { at: at(0), type: 'error', chapterId: 'c', text: `第一行\n第二行 ${'长'.repeat(500)}` },
    { at: at(1), type: 'error', text: '401 Incorrect API key provided: sk-abcd****wxyz；key 是 abc123456xyz' },
  ];
  const out = lines(formatTrace({ header: ['服务商：deepseek'], entries, now: at(2), secrets: ['abc123456xyz'] }));
  const long = out.find((l) => l.includes('第一行'));
  assert.ok(long.includes('第一行 第二行 长长'));
  assert.ok(long.endsWith('…'));
  assert.ok(long.length < 260);
  assert.ok(!out.join('\n').includes('sk-abcd'));
  assert.ok(!out.join('\n').includes('abc123456xyz'));
  assert.ok(out.join('\n').includes('[已隐藏]'));
});

test('formatTrace：每种事件各写一行（包括只有侧边栏才会产生的），缺的字段写 -，不认识的类型退回 json', () => {
  const usage = { promptHit: 60, promptMiss: 40, completion: 20 };
  const samples = [
    // 来自侧边栏
    ['flip', { seq: 1, chapters: ['S1'], pageIds: ['S1-0-1000'], known: true, ready: true, paragraphs: 3, pending: 0, queued: 0, blocked: 0 }],
    ['flip', { seq: 2, chapters: ['S1'], pageIds: ['S1-1000-2000', 'S1-2000-3000'], known: true, ready: false, paragraphs: 4, pending: 3, queued: 1, blocked: 1, previousReady: false }],
    ['flip', { seq: 3, chapters: ['S1'], pageIds: ['S1-3000-4000'], known: false, reason: 'pages', ready: false }],
    ['flip', { seq: 4, chapters: ['S1'], pageIds: ['S1-3000-4000'], known: false, reason: 'session', ready: false }],
    ['flip', { seq: 5, first: true, chapters: ['S1'], pageIds: ['S1-0-1000'], known: true, ready: true, paragraphs: 2, pending: 0, queued: 0, blocked: 0 }],
    ['ready', { seq: 2, ms: 8300, chapters: ['S1'] }],
    ['pages', { chapterId: 'S1', count: 2, added: 2, removed: 0, pageIds: ['S1-1000-2000', 'S1-2000-3000'], source: 'message' }],
    ['pages', { chapterId: 'S1', count: 4, added: 3, removed: 2, pageIds: ['a', 'b', 'c', 'd'], source: 'snapshot' }],
    [
      'refill',
      {
        analyze: true, reason: 'short', reasonText: '余量不够，补齐', force: false, chapters: ['S1'], screen: 2, ahead: 3, leadPages: 1, leadChars: 400,
        targetScreens: 2, targetChars: 1000, hold: true, holding: true, free: 2, held: 1, blocked: 1, blockedPageIds: ['S1-3000-4000'],
      },
    ],
    ['refill', { skipped: 'no-pages', force: false }],
    ['judge', { phase: 'request' }],
    ['judge', { phase: 'done', suitable: false, kind: '小说', ms: 2400 }],
    ['judge', { phase: 'fail', error: '返回的内容无法解析（not-json）', ms: 900 }],
    ['judge', { phase: 'existing' }],
    ['action', { name: '保存设置', detail: '改动了：model、API key 有改动' }],
    ['error', { chapterId: 'S1', text: '429 请求太频繁' }],
    // 来自 analyzer
    ['round-start', { chapterId: 'S1', candidates: 5, held: 2, includeTrailing: false, holdLastPage: true, supplement: 1, batches: 2 }],
    ['request-start', { kind: 'batch', chapterId: 'S1', paragraphIds: ['p1', 'p2'], pageIds: ['S1-0-1000'], chars: 600, contextChars: 120, supplement: true, sections: 1, visiblePageCount: 0 }],
    ['request-end', { kind: 'batch', chapterId: 'S1', ms: 5200, paragraphs: 2, chars: 600, contextChars: 120, usage: { ...usage, reasoning: 8 }, ok: true, error: '有 1 段缺失，下次重试', sections: 1, tops: 1, results: 1 }],
    ['request-start', { kind: 'section', chapterId: 'S1', paragraphIds: [], pageIds: [], chars: 0, contextChars: 0, supplement: false, sections: 2 }],
    ['request-end', { kind: 'checklist', chapterId: 'S1', ms: 3000, paragraphs: 0, chars: 0, contextChars: 0, usage, ok: false, error: '返回内容为空', sections: 0, tops: 0, results: 0 }],
    ['round-end', { chapterId: 'S1', error: null }],
    ['round-end', { chapterId: 'S1', error: '401 Authentication Fails' }],
    ['flip', {}],
    ['something-new', { a: 1 }],
  ];
  const entries = samples.map(([type, data], i) => ({ at: at(i), type, ...data }));
  const out = lines(formatTrace({ entries, now: at(100) }));
  const body = out.slice(out.indexOf('时间线（从早到晚）：') + 1);
  const stripped = body.map((l) => l.replace(/^\d\d:\d\d:\d\d\.\d{3}  \+\d+\.\ds  /, ''));
  assert.equal(body.length, samples.length);
  assert.deepEqual(
    stripped,
    [
      '[翻页] #1 章 S1，可见页 S1-0-1000；可见页上的正文 3 段，已全部分析好',
      '[翻页] #2 章 S1，可见页 S1-1000-2000, S1-2000-3000；可见页上的正文 4 段，没分析好 3 段（已排上 1 段，半截结尾暂时发不了 1 段，还没排上 1 段）；上一次翻页的内容还没分析好就又翻了',
      '[翻页] #3 章 S1，可见页 S1-3000-4000；页数据还没到，等页数据到了再判断',
      '[翻页] #4 章 S1，可见页 S1-3000-4000；这一章的分析记录还没载入，等载入后再判断',
      '[翻页] #5 章 S1，可见页 S1-0-1000；这是打开侧边栏或换书后的第一个位置，不计入翻页统计',
      '[就绪] 第 2 次翻页的可见页已全部分析好，距翻页 8.3 秒',
      '[页加载] 章 S1 到 2 页（S1-1000-2000, S1-2000-3000）（页消息）',
      '[页加载] 章 S1 到 4 页（a, b … 共 4 页），其中新增 3 页，重新分页删掉旧页 2 页（快照）',
      '[补齐判断] 分析，余量不够，补齐（short）；章 S1；一屏 2 页，当前屏后面已加载 3 页，连续分析好 1 页 400 字（目标 2 屏且 1000 字）；没分析的页：可发 2 页，留后 1 页，半截结尾发不了 1 页（S1-3000-4000）；留后 是，最后一页留作后文',
      '[补齐判断] 没有判断：可见页所在的章还没有页数据，等页数据到了再判断',
      '[书籍判断] 发出判断请求',
      '[书籍判断] 判断完成：不适合（小说），耗时 2.4 秒',
      '[书籍判断] 判断失败：返回的内容无法解析（not-json），耗时 0.9 秒',
      '[书籍判断] 这本书以前分析过，记为适合，不发判断请求',
      '[操作] 保存设置：改动了：model、API key 有改动',
      '[错误] 章 S1：429 请求太频繁',
      '[本轮开始] 章 S1，发 5 段，分 2 批（含补充轮 1 段），留后 2 段（这一轮允许留后）',
      '[请求开始] 批次：章 S1，2 段（p1, p2），600 字，后文 120 字，涉及页 S1-0-1000，其中 0 页是当前可见页，补充轮，列出 1 个小节',
      '[请求结束] 批次：章 S1，成功（有 1 段缺失，下次重试），耗时 5.2 秒，写入结果 1 段，小节 1 个、重点句 1 句，输入命中 60 未命中 40，输出 20（思考 8）',
      '[请求开始] 小节重点：章 S1，列出 2 个小节',
      '[请求结束] 清单：章 S1，失败（返回内容为空），耗时 3.0 秒，写入结果 0 段，输入命中 60 未命中 40，输出 20',
      '[本轮结束] 章 S1，正常结束',
      '[本轮结束] 章 S1，出错：401 Authentication Fails',
      '[翻页] #- 章 -，可见页 -；可见页上的正文 - 段，没分析好 - 段（已排上 - 段，半截结尾暂时发不了 - 段，还没排上 0 段）',
      '[something-new] {"a":1}',
    ],
  );
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pageOrder,
  chapterOrder,
  compareChapters,
  screenScope,
  paragraphsOnPages,
  pointsForParagraphs,
  paragraphLocations,
  normalizeStaticPages,
  staticPagesByChapter,
  staticPageIndex,
  staticLocations,
  formatLocation,
  pointRef,
  pointFirstLocation,
  locationHint,
  reasonWithPages,
  sortByMentions,
  termKey,
  termsInText,
  chapterEnded,
  lastPageOf,
  latestSummary,
  uncoveredPoints,
  nextConsolidation,
} from '../src/lib/points.js';
import { segmentChapter } from '../src/lib/segment.js';
import { makePage, chars } from './helpers.js';

const CH3 = 'Section0003.xhtml';
const CH4 = 'Section0004.xhtml';
const CH10 = 'Section0010.xhtml';

// 页 id：<章节id>-<起始偏移>-<页底像素>
const pg = (ch, begin, bottom = 1000) => `${ch}-${begin}-${bottom}`;
const map = (obj) => new Map(Object.entries(obj));

test('pageOrder：解析章节、起始偏移、页底，解析不了返回 null', () => {
  assert.deepEqual(pageOrder(pg(CH3, 120, 2000)), { section: CH3, begin: 120, bottom: 2000 });
  assert.deepEqual(pageOrder('Text/ch1.html-0-900'), { section: 'Text/ch1.html', begin: 0, bottom: 900 });
  for (const bad of ['', 'abc', 'Section1.xhtml-1', 'Section1.xhtml-a-b', null, undefined, 5, {}]) {
    assert.equal(pageOrder(bad), null, String(bad));
  }
});

test('chapterOrder 与 compareChapters：按数字而不是字典序排章节', () => {
  assert.equal(chapterOrder(CH10), 10);
  assert.equal(chapterOrder('Section3.xhtml'), 3);
  assert.equal(chapterOrder('cover.xhtml'), null);
  assert.equal(chapterOrder(null), null);
  assert.ok(compareChapters(CH3, CH10) < 0);
  // 不补零时字典序里 10 排在 3 前面，必须按数字比
  assert.ok(compareChapters('Section3.xhtml', 'Section10.xhtml') < 0);
  assert.ok(compareChapters('Section10.xhtml', 'Section3.xhtml') > 0);
  assert.equal(compareChapters(CH3, CH3), 0);
  // 没有数字时退回字符串比较，且不报错
  assert.ok(compareChapters('a.xhtml', 'b.xhtml') < 0);
  assert.ok(compareChapters('cover.xhtml', 'Section1.xhtml') !== 0);
  // 数字相同、字符串不同时仍然能分出先后
  assert.notEqual(compareChapters('Section3.xhtml', 'Section03.xhtml'), 0);
});

test('screenScope screen：只取可见页，按书序，丢掉解析不了的和重复的', () => {
  const visible = [pg(CH3, 500), pg(CH3, 100), 'bad-id', pg(CH3, 500)];
  assert.deepEqual(screenScope('screen', visible, new Map()), [pg(CH3, 100), pg(CH3, 500)]);
  assert.deepEqual(screenScope('screen', [], new Map()), []);
  assert.deepEqual(screenScope('screen', undefined, undefined), []);
});

test('screenScope screen2：可见页加上前面紧挨着的、数量相同的页', () => {
  const pages = map({ [CH3]: [pg(CH3, 0), pg(CH3, 100), pg(CH3, 200), pg(CH3, 300), pg(CH3, 400)] });
  // 单页：加上前一页
  assert.deepEqual(screenScope('screen2', [pg(CH3, 300)], pages), [pg(CH3, 200), pg(CH3, 300)]);
  // 双页并排：加上前面两页
  assert.deepEqual(screenScope('screen2', [pg(CH3, 300), pg(CH3, 400)], pages), [
    pg(CH3, 100),
    pg(CH3, 200),
    pg(CH3, 300),
    pg(CH3, 400),
  ]);
  // 前面的页不够时有多少取多少
  assert.deepEqual(screenScope('screen2', [pg(CH3, 100), pg(CH3, 200)], pages), [pg(CH3, 0), pg(CH3, 100), pg(CH3, 200)]);
});

test('screenScope screen2：第一页没有上一屏；可见页还没加载进来时只返回可见页', () => {
  const pages = map({ [CH3]: [pg(CH3, 0), pg(CH3, 100)] });
  assert.deepEqual(screenScope('screen2', [pg(CH3, 0)], pages), [pg(CH3, 0)]);
  assert.deepEqual(screenScope('screen2', [pg(CH3, 999)], pages), [pg(CH3, 999)]);
  assert.deepEqual(screenScope('screen2', [pg(CH3, 100)], new Map()), [pg(CH3, 100)]);
  assert.deepEqual(screenScope('screen2', [pg(CH3, 100)], undefined), [pg(CH3, 100)]);
  assert.deepEqual(screenScope('screen2', [], pages), []);
});

test('screenScope screen2：可以跨到上一章的末尾，章节按数字排序', () => {
  const pages = map({
    [CH10]: [pg(CH10, 0), pg(CH10, 100)],
    [CH3]: [pg(CH3, 0), pg(CH3, 100), pg(CH3, 200)],
  });
  // 第 10 章的第一页：上一屏是第 3 章的最后一页（Map 的插入顺序是 10 在前，不能依赖它）
  assert.deepEqual(screenScope('screen2', [pg(CH10, 0)], pages), [pg(CH3, 200), pg(CH10, 0)]);
  // 双页横跨两章：可见页是第 3 章末页和第 10 章首页，前面再取两页
  assert.deepEqual(screenScope('screen2', [pg(CH3, 200), pg(CH10, 0)], pages), [
    pg(CH3, 0),
    pg(CH3, 100),
    pg(CH3, 200),
    pg(CH10, 0),
  ]);
});

test('screenScope：chapter 和未知的范围不在这里处理，返回空数组', () => {
  const pages = map({ [CH3]: [pg(CH3, 0)] });
  assert.deepEqual(screenScope('chapter', [pg(CH3, 0)], pages), []);
  assert.deepEqual(screenScope('bogus', [pg(CH3, 0)], pages), []);
  assert.deepEqual(screenScope(undefined, [pg(CH3, 0)], pages), []);
});

test('paragraphsOnPages：pageIds 与集合有交集的段落，跨页段落两边都算', () => {
  const ps = [
    { id: 'p0', pageIds: ['a'] },
    { id: 'p10', pageIds: ['a', 'b'] },
    { id: 'p20', pageIds: ['b'] },
    { id: 'p30', kind: 'heading', pageIds: ['c'] },
    { id: 'p40' },
    null,
  ];
  assert.deepEqual(paragraphsOnPages(ps, new Set(['b'])).map((p) => p.id), ['p10', 'p20']);
  assert.deepEqual(paragraphsOnPages(ps, ['a', 'c']).map((p) => p.id), ['p0', 'p10', 'p30']);
  assert.deepEqual(paragraphsOnPages(ps, new Set()), []);
  assert.deepEqual(paragraphsOnPages(null, new Set(['a'])), []);
});

test('pointsForParagraphs：取 ids 与集合有交集的要点，按 ids 里最小的位置排序', () => {
  const kps = [
    { point: '丙', ids: ['p300'] },
    { point: '甲', ids: ['p200', 'p100'] },
    { point: '乙', ids: ['p150'] },
    { point: '无关', ids: ['p900'] },
    { point: '无 ids', ids: [] },
  ];
  const starts = new Map([['p100', 100], ['p150', 150], ['p200', 200], ['p300', 300], ['p900', 900]]);
  const got = pointsForParagraphs(kps, new Set(['p100', 'p150', 'p300']), starts);
  assert.deepEqual(got.map((k) => k.point), ['甲', '乙', '丙']);
  // starts 也可以是普通对象
  assert.deepEqual(
    pointsForParagraphs(kps, ['p100', 'p150', 'p300'], { p100: 100, p150: 150, p300: 300 }).map((k) => k.point),
    ['甲', '乙', '丙'],
  );
});

test('pointsForParagraphs：没有位置信息的要点排在最后，位置相同时保持原来的先后，坏数据被跳过', () => {
  const kps = [
    { point: '没位置', ids: ['px'] },
    { point: '同位置一', ids: ['pa'] },
    { point: '同位置二', ids: ['pb'] },
    { point: '有位置', ids: ['pc'] },
    { ids: ['pa'] },
    { point: '没有 ids 数组' },
    null,
    'x',
  ];
  const starts = { pa: 50, pb: 50, pc: 10 };
  const got = pointsForParagraphs(kps, new Set(['px', 'pa', 'pb', 'pc']), starts);
  assert.deepEqual(got.map((k) => k.point), ['有位置', '同位置一', '同位置二', '没位置']);
  assert.deepEqual(pointsForParagraphs(null, new Set(['pa']), starts), []);
  assert.deepEqual(pointsForParagraphs(kps, new Set(), starts), []);
  // starts 缺失时不报错，保持原来的先后
  assert.deepEqual(pointsForParagraphs(kps, new Set(['pa', 'pb']), undefined).map((k) => k.point), ['同位置一', '同位置二']);
});

// 页码表的一项：{ cid, pageNum, startOffset, endOffset }
const sp = (cid, pageNum, startOffset, endOffset) => ({ cid, pageNum, startOffset, endOffset });
// 交给 staticLocations 的段落：{ id, start, end, heading, partial }
const sPara = (start, end, extra = {}) => ({ id: `p${start}`, start, end, heading: false, partial: false, ...extra });

test('normalizeStaticPages：只保留合法的项，只复制四个字段，保持原来的顺序', () => {
  const raw = [
    { cid: CH3, pageNum: 5, startOffset: 0, endOffset: 99, extra: 'x', __vue__: {} },
    { cid: CH3, pageNum: 6, startOffset: 100, endOffset: -1 },
    { cid: '', pageNum: 7, startOffset: 0, endOffset: 1 },
    { cid: 5, pageNum: 7, startOffset: 0, endOffset: 1 },
    { cid: CH3, pageNum: 0, startOffset: 0, endOffset: 1 },
    { cid: CH3, pageNum: -2, startOffset: 0, endOffset: 1 },
    { cid: CH3, pageNum: 1.5, startOffset: 0, endOffset: 1 },
    { cid: CH3, pageNum: '8', startOffset: 0, endOffset: 1 },
    { cid: CH3, pageNum: 9, startOffset: -1, endOffset: 5 },
    { cid: CH3, pageNum: 9, startOffset: NaN, endOffset: 5 },
    { cid: CH3, pageNum: 9, startOffset: '3', endOffset: 5 },
    { cid: CH3, pageNum: 9, startOffset: 10, endOffset: 9 },
    { cid: CH3, pageNum: 9, startOffset: 10, endOffset: -2 },
    { cid: CH3, pageNum: 9, startOffset: 10, endOffset: Infinity },
    { cid: CH3, pageNum: 9, startOffset: 10, endOffset: NaN },
    { cid: CH3, pageNum: 9, startOffset: 10 },
    { cid: CH4, pageNum: 3, startOffset: 7, endOffset: 7 }, // endOffset 等于 startOffset 合法
    null,
    'x',
    5,
    [],
  ];
  const got = normalizeStaticPages(raw);
  assert.deepEqual(got, [
    sp(CH3, 5, 0, 99),
    sp(CH3, 6, 100, -1),
    sp(CH4, 3, 7, 7),
  ]);
  // 只带四个字段，并且是复制出来的新对象
  assert.deepEqual(Object.keys(got[0]).sort(), ['cid', 'endOffset', 'pageNum', 'startOffset']);
  assert.notEqual(got[0], raw[0]);
});

test('normalizeStaticPages：cid 最长 200 字；raw 不是数组返回空数组；超过 20000 项整张表无效', () => {
  assert.equal(normalizeStaticPages([sp('a'.repeat(200), 1, 0, 1)]).length, 1);
  assert.equal(normalizeStaticPages([sp('a'.repeat(201), 1, 0, 1)]).length, 0);
  for (const bad of [null, undefined, 'x', 5, {}, { length: 1, 0: sp(CH3, 1, 0, 1) }]) {
    assert.deepEqual(normalizeStaticPages(bad), [], String(bad));
  }
  const big = (n) => Array.from({ length: n }, (_, i) => sp(CH3, i + 1, i * 10, i * 10 + 9));
  assert.equal(normalizeStaticPages(big(20000)).length, 20000);
  assert.deepEqual(normalizeStaticPages(big(20001)), []);
});

test('staticPagesByChapter：两章混在一张表里时按 cid 分开，每章内部保持表里的顺序', () => {
  const pages = [sp(CH4, 20, 0, 49), sp(CH3, 5, 0, 99), sp(CH4, 21, 50, -1), sp(CH3, 6, 100, -1)];
  const by = staticPagesByChapter(pages);
  assert.deepEqual([...by.keys()], [CH4, CH3]);
  assert.deepEqual(by.get(CH3), [sp(CH3, 5, 0, 99), sp(CH3, 6, 100, -1)]);
  assert.deepEqual(by.get(CH4), [sp(CH4, 20, 0, 49), sp(CH4, 21, 50, -1)]);
  assert.equal(by.get('Section0099.xhtml'), undefined);
  for (const bad of [null, undefined, 'x', {}]) {
    const m = staticPagesByChapter(bad);
    assert.ok(m instanceof Map);
    assert.equal(m.size, 0);
  }
});

test('staticPageIndex：照阅读器的规则，第一个 endOffset 为 -1 或 offset 不大于 endOffset 的项', () => {
  const ch = [sp(CH3, 211, 0, 499), sp(CH3, 212, 500, 999), sp(CH3, 213, 1000, -1)];
  assert.equal(staticPageIndex(ch, 0), 0);
  assert.equal(staticPageIndex(ch, 250), 0);
  // offset 正好等于 endOffset，属于这一页
  assert.equal(staticPageIndex(ch, 499), 0);
  assert.equal(staticPageIndex(ch, 500), 1);
  assert.equal(staticPageIndex(ch, 999), 1);
  // 最后一页 endOffset 为 -1，后面所有偏移都落在它上面
  assert.equal(staticPageIndex(ch, 1000), 2);
  assert.equal(staticPageIndex(ch, 99999), 2);
  // 比第一页起点还靠前时，规则只看 endOffset，仍然落在第一项
  assert.equal(staticPageIndex([sp(CH3, 5, 100, 199)], 50), 0);
});

test('staticPageIndex：找不到或输入不合法时返回 -1', () => {
  const noTail = [sp(CH3, 1, 0, 99), sp(CH3, 2, 100, 199)];
  assert.equal(staticPageIndex(noTail, 200), -1);
  assert.equal(staticPageIndex(noTail, 199), 1);
  assert.equal(staticPageIndex([], 5), -1);
  for (const bad of [NaN, Infinity, -Infinity, '5', null, undefined, {}]) {
    assert.equal(staticPageIndex(noTail, bad), -1, String(bad));
  }
  for (const bad of [null, undefined, 'x', 5, {}]) assert.equal(staticPageIndex(bad, 5), -1, String(bad));
});

test('staticLocations：同一页多段按起始偏移排序，页码取页码表里的 pageNum', () => {
  const ch = [sp(CH3, 211, 0, 499), sp(CH3, 212, 500, 999), sp(CH3, 213, 1000, -1)];
  const locs = staticLocations(ch, [
    sPara(0, 100),
    sPara(100, 300),
    sPara(300, 480),
    sPara(500, 700),
    sPara(700, 900),
    sPara(1000, 1200),
  ]);
  assert.deepEqual(locs.get('p0'), { page: 211, para: 1 });
  assert.deepEqual(locs.get('p100'), { page: 211, para: 2 });
  assert.deepEqual(locs.get('p300'), { page: 211, para: 3 });
  assert.deepEqual(locs.get('p500'), { page: 212, para: 1 });
  assert.deepEqual(locs.get('p700'), { page: 212, para: 2 });
  assert.deepEqual(locs.get('p1000'), { page: 213, para: 1 });
  assert.equal(locs.size, 6);
});

test('staticLocations：跨页的段落在起始页算位置，在下一页占第 1 位，新开始的第一段是第 2 段', () => {
  const ch = [sp(CH3, 211, 0, 499), sp(CH3, 212, 500, 999), sp(CH3, 213, 1000, -1)];
  const locs = staticLocations(ch, [
    sPara(0, 100),
    sPara(100, 700), // 从 211 页跨到 212 页
    sPara(700, 800),
    sPara(800, 1100), // 从 212 页跨到 213 页
    sPara(1100, 1300),
  ]);
  assert.deepEqual(locs.get('p100'), { page: 211, para: 2 });
  assert.deepEqual(locs.get('p700'), { page: 212, para: 2 });
  assert.deepEqual(locs.get('p800'), { page: 212, para: 3 });
  assert.deepEqual(locs.get('p1100'), { page: 213, para: 2 });
});

test('staticLocations：一个段落跨三页时中间那页只有它，下一个段落是那页的第 2 段；end 正好在页边界不算延续', () => {
  const ch = [sp(CH3, 1, 0, 499), sp(CH3, 2, 500, 999), sp(CH3, 3, 1000, -1)];
  const locs = staticLocations(ch, [
    sPara(0, 1200), // 跨三页
    sPara(1200, 1300),
  ]);
  assert.deepEqual(locs.get('p0'), { page: 1, para: 1 });
  assert.deepEqual(locs.get('p1200'), { page: 3, para: 2 });
  // end 是最后一个字之后的位置：end 为 500 时最后一个字在 499，仍在第 1 页，下一页没有延续
  const edge = staticLocations(ch, [sPara(0, 500), sPara(500, 600)]);
  assert.deepEqual(edge.get('p500'), { page: 2, para: 1 });
  // end 缺失、不是有限数或不大于 start 时不算延续
  for (const end of [undefined, NaN, Infinity, 0, -5]) {
    const m = staticLocations(ch, [sPara(0, end), sPara(500, 600)]);
    assert.deepEqual(m.get('p500'), { page: 2, para: 1 }, String(end));
  }
});

test('staticLocations：标题不计数也没有位置', () => {
  const ch = [sp(CH3, 7, 0, 499), sp(CH3, 8, 500, -1)];
  const locs = staticLocations(ch, [
    sPara(0, 50, { heading: true }),
    sPara(50, 200),
    sPara(200, 520, { heading: true }), // 跨页的标题不让下一页产生延续
    sPara(520, 700),
  ]);
  assert.equal(locs.has('p0'), false);
  assert.equal(locs.has('p200'), false);
  assert.deepEqual(locs.get('p50'), { page: 7, para: 1 });
  assert.deepEqual(locs.get('p520'), { page: 8, para: 1 });
});

test('staticLocations：段首没加载全的段落计数但自己没有位置', () => {
  const ch = [sp(CH3, 7, 0, 499), sp(CH3, 8, 500, -1)];
  const locs = staticLocations(ch, [
    sPara(10, 120, { partial: true }), // 第一个加载的页顶部，段首没加载全
    sPara(120, 300),
    sPara(300, 600),
    sPara(600, 700),
  ]);
  assert.equal(locs.has('p10'), false);
  assert.deepEqual(locs.get('p120'), { page: 7, para: 2 });
  assert.deepEqual(locs.get('p300'), { page: 7, para: 3 });
  assert.deepEqual(locs.get('p600'), { page: 8, para: 2 });
  // 跨页的段落自己没有位置时，仍然让下一页的第 1 位被占住
  const crossing = staticLocations(ch, [sPara(400, 700, { partial: true }), sPara(700, 800)]);
  assert.equal(crossing.has('p400'), false);
  assert.deepEqual(crossing.get('p700'), { page: 8, para: 2 });
});

test('staticLocations：段首没加载全的段落起点落在另一个段落里时，是那个段落的后半截，不重复计数', () => {
  const ch = [sp(CH3, 7, 0, 499), sp(CH3, 8, 500, -1)];
  // 侧边栏重开：第 7 页的段落按分析结果里的起点和终点补进来（p300 跨到第 8 页），
  // 新分段里第 8 页顶部的那一截成了独立的、段首没加载全的段落 p500
  const locs = staticLocations(ch, [
    sPara(100, 300),
    sPara(300, 650),
    sPara(500, 650, { partial: true }),
    sPara(650, 800),
    sPara(800, 900),
  ]);
  assert.deepEqual(locs.get('p300'), { page: 7, para: 2 });
  assert.equal(locs.has('p500'), false);
  // 第 8 页：延续下来的 p300 占第 1 位，p650 是第 2 段，p800 是第 3 段
  assert.deepEqual(locs.get('p650'), { page: 8, para: 2 });
  assert.deepEqual(locs.get('p800'), { page: 8, para: 3 });
  // 没有别的段落盖住它时，段首没加载全的段落仍然计数
  const alone = staticLocations(ch, [sPara(500, 650, { partial: true }), sPara(650, 800)]);
  assert.deepEqual(alone.get('p650'), { page: 8, para: 2 });
  // 别的段落终点未知时判断不了，保守地仍然计数；起点正好相同、或在终点上的不算落在范围里
  const unknown = staticLocations(ch, [sPara(300, undefined), sPara(500, 650, { partial: true }), sPara(650, 800)]);
  assert.deepEqual(unknown.get('p650'), { page: 8, para: 2 });
  const touching = staticLocations(ch, [sPara(300, 500), sPara(500, 650, { partial: true }), sPara(650, 800)]);
  assert.deepEqual(touching.get('p650'), { page: 8, para: 2 });
});

test('staticLocations：start 不是有限数或查不到页的段落被跳过，不影响别的段落的序号', () => {
  const ch = [sp(CH3, 1, 0, 99), sp(CH3, 2, 100, 199)]; // 最后一页的 endOffset 不是 -1，200 以后查不到页
  const locs = staticLocations(ch, [
    { id: 'pa', start: NaN, end: 50, heading: false, partial: false },
    { id: 'pb', start: undefined, end: 50, heading: false, partial: false },
    { id: 'pc', start: '5', end: 50, heading: false, partial: false },
    sPara(10, 50),
    sPara(150, 250),
    sPara(300, 400), // 查不到页
    null,
    'x',
  ]);
  assert.deepEqual([...locs.keys()].sort(), ['p10', 'p150']);
  assert.deepEqual(locs.get('p10'), { page: 1, para: 1 });
  // p150 的 end 是 250，end - 1 查不到页，所以不算延续；它自己是第 2 页的第 1 段
  assert.deepEqual(locs.get('p150'), { page: 2, para: 1 });
});

test('staticLocations：chapterPages 为空或输入不合法时返回空 Map', () => {
  const ch = [sp(CH3, 1, 0, -1)];
  for (const bad of [[], null, undefined, 'x', {}]) {
    const m = staticLocations(bad, [sPara(0, 10)]);
    assert.ok(m instanceof Map);
    assert.equal(m.size, 0);
  }
  for (const bad of [null, undefined, 'x', {}, []]) {
    const m = staticLocations(ch, bad);
    assert.ok(m instanceof Map);
    assert.equal(m.size, 0);
  }
});

test('staticLocations：两章混在一张表里，按 cid 分开后各用各的页码，页内序号互不影响', () => {
  const by = staticPagesByChapter([
    sp(CH3, 10, 0, 499),
    sp(CH4, 40, 0, 99),
    sp(CH3, 11, 500, -1),
    sp(CH4, 41, 100, -1),
  ]);
  // 两章的段落 id 会重复（都是 p 加章内偏移），各章单独算
  const l3 = staticLocations(by.get(CH3), [sPara(0, 100), sPara(100, 600), sPara(600, 700)]);
  const l4 = staticLocations(by.get(CH4), [sPara(0, 50), sPara(50, 150), sPara(150, 200)]);
  assert.deepEqual(l3.get('p100'), { page: 10, para: 2 });
  assert.deepEqual(l3.get('p600'), { page: 11, para: 2 });
  assert.deepEqual(l4.get('p0'), { page: 40, para: 1 });
  assert.deepEqual(l4.get('p50'), { page: 40, para: 2 });
  assert.deepEqual(l4.get('p150'), { page: 41, para: 2 });
});

test('staticLocations：用 segmentChapter 的真实输出，页内序号与版面一致', () => {
  // 版式：每行 10 个字，首行缩进 2 个字。第 1 页两个段落，第二个段落跨到第 2 页，第 2 页再开始两个段落。
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(10, 3) }],
  });
  const p2 = makePage({
    beginOffset: p1.endOffset,
    pageIndex: 1,
    lines: [{ text: chars(10, 4) }, { text: chars(4, 5) }, { text: chars(8, 6), x: 80 }, { text: chars(4, 7) }, { text: chars(8, 8), x: 80 }],
  });
  const { paragraphs } = segmentChapter([p1, p2]);
  assert.equal(paragraphs.length, 4);
  // 阅读器的页码表：这两页分别是全书第 7、8 页，最后一页的 endOffset 是 -1
  const table = [sp(p1.chapterId, 7, p1.beginOffset, p1.endOffset - 1), sp(p1.chapterId, 8, p2.beginOffset, -1)];
  const locs = staticLocations(
    table,
    paragraphs.map((p) => ({ id: p.id, start: p.start, end: p.end, heading: p.kind === 'heading', partial: p.partialStart })),
  );
  const got = paragraphs.map((p) => formatLocation(locs.get(p.id)));
  // 第 2 页顶部是延续的段落（占第 1 位），后面新开始的两个段落是第 2、第 3 段
  assert.deepEqual(got, ['p7-1', 'p7-2', 'p8-2', 'p8-3']);
});

// 造一个段落：只带 paragraphLocations 用到的字段
const para = (id, pageIds, firstPageIndex, extra = {}) => ({ id, kind: 'text', pageIds, firstPageIndex, partialStart: false, ...extra });

test('paragraphLocations：page 是 firstPageIndex + 1，para 是在起始页上排第几', () => {
  const P0 = pg(CH3, 0);
  const P1 = pg(CH3, 500);
  const paragraphs = [
    para('p0', [P0], 0),
    para('p100', [P0], 0),
    para('p300', [P0, P1], 0), // 跨页：从第 1 页开始，延续到第 2 页
    para('p600', [P1], 1),
    para('p700', [P1], 1),
  ];
  const locs = paragraphLocations(paragraphs);
  assert.deepEqual(locs.get('p0'), { page: 1, para: 1 });
  assert.deepEqual(locs.get('p100'), { page: 1, para: 2 });
  assert.deepEqual(locs.get('p300'), { page: 1, para: 3 }); // 取起始页上的位置
  // 第 2 页顶部是上一页延续下来的 p300，它占第 1 位，这一页新开始的第一个段落是第 2 段
  assert.deepEqual(locs.get('p600'), { page: 2, para: 2 });
  assert.deepEqual(locs.get('p700'), { page: 2, para: 3 });
  assert.equal(locs.size, 5);
});

test('paragraphLocations：标题不计数也没有位置，段首没加载全的段落没有位置但仍然计数', () => {
  const P0 = pg(CH3, 0);
  const P1 = pg(CH3, 500);
  const paragraphs = [
    // 第一个加载的页：顶部是上一页延续下来的、段首没加载全的段落
    para('p10', [P0], 4, { partialStart: true }),
    { id: 'p50', kind: 'heading', pageIds: [P0], firstPageIndex: 4, partialStart: false },
    para('p80', [P0, P1], 4),
    para('p400', [P1], 5),
  ];
  const locs = paragraphLocations(paragraphs);
  assert.equal(locs.has('p10'), false);
  assert.equal(locs.has('p50'), false);
  // p10 占第 1 位，标题不占，所以 p80 是第 2 段
  assert.deepEqual(locs.get('p80'), { page: 5, para: 2 });
  // 第 6 页顶部是延续下来的 p80，p400 是第 2 段
  assert.deepEqual(locs.get('p400'), { page: 6, para: 2 });
});

test('paragraphLocations：结果 label 为 heading 的正文段落（模型认出的小标题）和标题一样不计数、没有位置', () => {
  const P0 = pg(CH3, 0);
  const paragraphs = [para('p0', [P0], 0), para('p40', [P0], 0), para('p60', [P0], 0)];
  const results = { p40: { label: 'heading' }, p60: { label: 'evidence' } };
  const locs = paragraphLocations(paragraphs, results);
  assert.deepEqual(locs.get('p0'), { page: 1, para: 1 });
  assert.equal(locs.has('p40'), false);
  assert.deepEqual(locs.get('p60'), { page: 1, para: 2 });
  // 不传 results 或传了不合法的值时只认 kind
  assert.deepEqual(paragraphLocations(paragraphs).get('p60'), { page: 1, para: 3 });
  assert.deepEqual(paragraphLocations(paragraphs, null).get('p60'), { page: 1, para: 3 });
  assert.deepEqual(paragraphLocations(paragraphs, { p40: null }).get('p60'), { page: 1, para: 3 });
});

test('paragraphLocations：firstPageIndex 不是有限数字的段落没有位置；输入不合法时返回空 Map', () => {
  const P0 = pg(CH3, 0);
  const locs = paragraphLocations([para('pa', [P0], null), para('pb', [P0], undefined), para('pc', [P0], NaN), para('pd', [P0], 0)]);
  assert.deepEqual([...locs.keys()], ['pd']);
  // 没有位置的段落仍然占页内的序号
  assert.deepEqual(locs.get('pd'), { page: 1, para: 4 });
  for (const bad of [null, undefined, 'x', 5, {}]) {
    const m = paragraphLocations(bad);
    assert.ok(m instanceof Map);
    assert.equal(m.size, 0);
  }
  // 坏条目被跳过，不报错
  assert.equal(paragraphLocations([null, 'x', { id: 'p1', kind: 'text' }, para('p2', [], 0)]).size, 0);
});

test('paragraphLocations：用 segmentChapter 的真实输出，段落页码和页内序号与版面一致', () => {
  // 版式：每行 10 个字，首行缩进 2 个字。第 1 页两个段落，第二个段落跨到第 2 页，第 2 页再开始两个段落。
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(10, 3) }],
  });
  const p2 = makePage({
    beginOffset: p1.endOffset,
    pageIndex: 1,
    lines: [{ text: chars(10, 4) }, { text: chars(4, 5) }, { text: chars(8, 6), x: 80 }, { text: chars(4, 7) }, { text: chars(8, 8), x: 80 }],
  });
  const { paragraphs } = segmentChapter([p1, p2]);
  assert.equal(paragraphs.length, 4);
  const locs = paragraphLocations(paragraphs);
  const got = paragraphs.map((p) => formatLocation(locs.get(p.id)));
  // 第 2 页顶部是延续的段落（占第 1 位），后面新开始的两个段落是第 2、第 3 段
  assert.deepEqual(got, ['p1-1', 'p1-2', 'p2-2', 'p2-3']);
});

test('formatLocation：p页码-段号，位置无效时返回空字符串', () => {
  assert.equal(formatLocation({ page: 5, para: 2 }), 'p5-2');
  assert.equal(formatLocation({ page: 162, para: 1 }), 'p162-1');
  for (const bad of [null, undefined, {}, { page: 5 }, { para: 2 }, { page: NaN, para: 1 }, { page: 1, para: Infinity }, 'p5-2']) {
    assert.equal(formatLocation(bad), '', String(bad));
  }
});

test('pointRef：取书序最靠前的有位置的段落，多处提及加"等 N 处"', () => {
  const locs = new Map([
    ['pa', { page: 7, para: 1 }],
    ['pb', { page: 5, para: 2 }],
    ['pc', { page: 9, para: 4 }],
  ]);
  const starts = new Map([
    ['pa', 700],
    ['pb', 500],
    ['pc', 900],
  ]);
  const locOf = (id) => locs.get(id) ?? null;
  const startOf = (id) => starts.get(id) ?? null;
  assert.equal(pointRef(['pb'], locOf, startOf), 'p5-2');
  // ids 的顺序不是书序时，按起始偏移取最靠前的
  assert.equal(pointRef(['pc', 'pa', 'pb'], locOf, startOf), 'p5-2 等 3 处');
  assert.equal(pointRef(['pa', 'pc'], locOf, startOf), 'p7-1 等 2 处');
  // 重复的 id 只算一处
  assert.equal(pointRef(['pb', 'pb', 'pb'], locOf, startOf), 'p5-2');
  assert.equal(pointRef(['pc', 'pa', 'pa'], locOf, startOf), 'p7-1 等 2 处');
});

test('pointRef：最靠前的段落没有位置时，取排在它后面第一个有位置的；n 仍然是全部处数', () => {
  const locOf = (id) => (id === 'pb' ? { page: 3, para: 5 } : null);
  const startOf = (id) => ({ pa: 100, pb: 200, pc: 300 })[id] ?? null;
  assert.equal(pointRef(['pc', 'pb', 'pa'], locOf, startOf), 'p3-5 等 3 处');
});

test('pointRef：起始偏移未知的排在后面并保持原来的先后', () => {
  const locs = { pa: { page: 8, para: 1 }, pb: { page: 2, para: 1 }, pc: { page: 3, para: 1 } };
  const locOf = (id) => locs[id] ?? null;
  // 只有 pa 知道偏移，它排第一，即使它的页码比另外两个大
  assert.equal(pointRef(['pb', 'pc', 'pa'], locOf, (id) => (id === 'pa' ? 10 : null)), 'p8-1 等 3 处');
  // 都不知道偏移：保持 ids 原来的先后
  assert.equal(pointRef(['pc', 'pb'], locOf, () => null), 'p3-1 等 2 处');
  // startOf 缺失时同样如此
  assert.equal(pointRef(['pc', 'pb'], locOf), 'p3-1 等 2 处');
});

test('pointRef：没有位置时，多处提及显示"N 处"，只有一处或没有 ids 时返回 null', () => {
  const none = () => null;
  assert.equal(pointRef(['pa', 'pb', 'pc'], none, none), '3 处');
  assert.equal(pointRef(['pa', 'pa', 'pb'], none, none), '2 处');
  assert.equal(pointRef(['pa'], none, none), null);
  assert.equal(pointRef([], none, none), null);
  for (const bad of [null, undefined, 'pa', 5, {}]) assert.equal(pointRef(bad, none, none), null, String(bad));
  // locOf 缺失、locOf 返回无效位置，都按没有位置处理
  assert.equal(pointRef(['pa', 'pb'], undefined, undefined), '2 处');
  assert.equal(pointRef(['pa', 'pb'], () => ({ page: NaN, para: 1 }), none), '2 处');
});

test('pointFirstLocation：和 pointRef 取同一处，没有位置时返回 null', () => {
  const locs = { pa: { page: 7, para: 1 }, pb: { page: 212, para: 2 }, pc: { page: 9, para: 4 } };
  const starts = { pa: 700, pb: 500, pc: 900 };
  const locOf = (id) => locs[id] ?? null;
  const startOf = (id) => starts[id] ?? null;
  // ids 不是书序时按起始偏移取最靠前的
  assert.deepEqual(pointFirstLocation(['pc', 'pa', 'pb'], locOf, startOf), { page: 212, para: 2 });
  assert.deepEqual(pointFirstLocation(['pb', 'pb'], locOf, startOf), { page: 212, para: 2 });
  // 最靠前的段落没有位置时，取排在它后面第一个有位置的
  assert.deepEqual(pointFirstLocation(['pa', 'px', 'pc'], (id) => (id === 'px' ? null : locOf(id)), (id) => (id === 'px' ? 1 : startOf(id))), { page: 7, para: 1 });
  // 都没有位置、没有 ids、参数缺失
  assert.equal(pointFirstLocation(['pa', 'pb'], () => null, startOf), null);
  assert.equal(pointFirstLocation([], locOf, startOf), null);
  assert.equal(pointFirstLocation(null, locOf, startOf), null);
  assert.equal(pointFirstLocation(['pa'], undefined, undefined), null);
  assert.equal(pointFirstLocation(['pa'], () => ({ page: NaN, para: 1 }), startOf), null);
});

test('locationHint：全书第几页的第几段，可以输进页脚的页码处跳转；位置无效时返回空字符串', () => {
  assert.equal(locationHint({ page: 212, para: 2 }), '全书第 212 页的第 2 段，可在阅读器页脚的页码处输入 212 跳转');
  assert.equal(locationHint({ page: 1, para: 1 }), '全书第 1 页的第 1 段，可在阅读器页脚的页码处输入 1 跳转');
  for (const bad of [null, undefined, {}, { page: 5 }, { page: NaN, para: 1 }, 'p5-2']) assert.equal(locationHint(bad), '', String(bad));
});

test('reasonWithPages：理由里这一章的段落 id 换成页码，有位置的换成 p页码-段号，没有位置但是这一章的换成"前文"，不是这一章的 id 原样保留', () => {
  const locs = { p8426: { page: 5, para: 2 }, p9000: { page: 12, para: 1 } };
  const locOf = (id) => locs[id] || null;
  const known = new Set(['p8426', 'p9000', 'p150']);
  assert.equal(reasonWithPages('重复 p8426 的观点', locOf, known), '重复 p5-2 的观点');
  assert.equal(reasonWithPages('p8426 已讲清楚，这里再举一例', locOf, known), 'p5-2 已讲清楚，这里再举一例');
  // 一条理由里有多个 id，各换各的；同一个 id 出现多次都换
  assert.equal(reasonWithPages('同 p8426、p9000，和 p8426 重复', locOf, known), '同 p5-2、p12-1，和 p5-2 重复');
  // 这一章的段落但没有位置（段首没加载全、标题等）：前文，两边的空格去掉
  assert.equal(reasonWithPages('重复 p150 的内容', locOf, known), '重复前文的内容');
  assert.equal(reasonWithPages('p150 已讲清楚', locOf, known), '前文已讲清楚');
  assert.equal(reasonWithPages('重复p150的内容', locOf, known), '重复前文的内容');
  // 有位置的和不是这一章的，空格原样保留
  assert.equal(reasonWithPages('同 p150、p8426 重复', locOf, known), '同前文、p5-2 重复');
  // 不是这一章的 id（模型编出来的、别的章的）：原样保留
  assert.equal(reasonWithPages('重复 p7777 的内容', locOf, known), '重复 p7777 的内容');
  // 没有 id、只是过渡：原样返回
  assert.equal(reasonWithPages('只是过渡', locOf, known), '只是过渡');
  assert.equal(reasonWithPages('', locOf, known), '');
});

test('reasonWithPages：只认完整的 id，p84261 不会被当成 p8426 的一部分，英文单词里的 p 不算；有位置的 id 不用查 isKnown', () => {
  const locOf = (id) => (id === 'p8426' ? { page: 5, para: 2 } : null);
  assert.equal(reasonWithPages('见 p84261 和 p842', locOf, new Set(['p8426'])), '见 p84261 和 p842');
  assert.equal(reasonWithPages('见 p84261 和 p842', locOf, new Set(['p84261', 'p842'])), '见前文和前文');
  assert.equal(reasonWithPages('step5 app8426 up8426 p8426a', locOf, () => true), 'step5 app8426 up8426 p8426a');
  assert.equal(reasonWithPages('p8426。', locOf), 'p5-2。');
  assert.equal(reasonWithPages('（p8426）', locOf), '（p5-2）');
  // 紧挨着中文和标点的 id 都能认出来
  assert.equal(reasonWithPages('重复p8426的观点，同p8426', locOf), '重复p5-2的观点，同p5-2');
});

test('reasonWithPages：isKnown 可以是函数、Set 或数组，不传时没有位置的 id 原样保留；locOf 不是函数时当作都没有位置；理由不是字符串返回空字符串，不修改输入', () => {
  const locOf = () => null;
  assert.equal(reasonWithPages('重复 p1', locOf, (id) => id === 'p1'), '重复前文');
  assert.equal(reasonWithPages('重复 p1', locOf, new Set(['p1'])), '重复前文');
  assert.equal(reasonWithPages('重复 p1', locOf, ['p1']), '重复前文');
  assert.equal(reasonWithPages('重复 p1', locOf), '重复 p1');
  assert.equal(reasonWithPages('重复 p1', locOf, 'p1'), '重复 p1');
  assert.equal(reasonWithPages('重复 p1', undefined, ['p1']), '重复前文');
  assert.equal(reasonWithPages('重复 p1', null, null), '重复 p1');
  for (const bad of [undefined, null, 5, {}, ['p1']]) assert.equal(reasonWithPages(bad, locOf, ['p1']), '');
  // 字符串不可变，换算只返回新字符串；locOf 返回无效位置（缺页码）时按没有位置处理
  const text = '重复 p1';
  assert.equal(reasonWithPages(text, () => ({ page: 3 }), ['p1']), '重复前文');
  assert.equal(text, '重复 p1');
});

test('sortByMentions：按提及次数从多到少，次数相同保持原来的先后，不修改输入', () => {
  const points = [
    { point: 'a', ids: ['p1'] },
    { point: 'b', ids: ['p1', 'p2', 'p3'] },
    { point: 'c', ids: ['p1'] },
    { point: 'd', ids: ['p1', 'p2'] },
    { point: 'e', ids: ['p5', 'p5'] }, // 去重后只有一处
    { point: 'f', ids: ['p1', 'p2', 'p3'] },
  ];
  const snapshot = structuredClone(points);
  const got = sortByMentions(points);
  assert.deepEqual(got.map((k) => k.point), ['b', 'f', 'd', 'a', 'c', 'e']);
  assert.notEqual(got, points);
  assert.deepEqual(points, snapshot);
  // 元素本身不是拷贝
  assert.equal(got[0], points[1]);
});

test('sortByMentions：ids 不是数组的按 0 算，排在最后；输入不是数组时返回空数组', () => {
  const points = [{ point: 'x' }, { point: 'y', ids: ['p1'] }, { point: 'z', ids: 'p1' }, null];
  assert.deepEqual(sortByMentions(points).map((k) => (k ? k.point : k)), ['y', 'x', 'z', null]);
  for (const bad of [null, undefined, 'x', 5, {}]) assert.deepEqual(sortByMentions(bad), []);
  assert.deepEqual(sortByMentions([]), []);
});

test('termKey：去掉末尾的全角或半角括号，ASCII 字母转小写，其他不动', () => {
  assert.equal(termKey('贝叶斯定理（Bayes theorem）'), '贝叶斯定理');
  assert.equal(termKey('贝叶斯定理 (Bayes theorem) '), '贝叶斯定理');
  assert.equal(termKey('Bayes’ Theorem'), 'bayes’ theorem');
  assert.equal(termKey('GDP'), 'gdp');
  assert.equal(termKey('Ünïcode ABC'), 'Ünïcode abc'); // 只转 ASCII 字母
  // 括号在中间不去掉；整个词都是括号时不能变成空
  assert.equal(termKey('甲（乙）丙'), '甲（乙）丙');
  assert.equal(termKey('（乙）'), '（乙）');
  assert.equal(termKey(''), '');
  assert.equal(termKey(null), '');
});

test('termsInText：匹配键出现在文字里的术语，括号术语用括号前的部分匹配，大小写不敏感', () => {
  const terms = [
    { term: '贝叶斯定理（Bayes theorem）', explain: 'a' },
    { term: 'GDP', explain: 'b' },
    { term: '边际效用', explain: 'c' },
    { term: '', explain: 'd' },
    null,
  ];
  assert.deepEqual(termsInText(terms, '本章用贝叶斯定理推断，gdp 也出现了。').map((t) => t.explain), ['a', 'b']);
  assert.deepEqual(termsInText(terms, 'Bayes theorem 只有括号里的英文').map((t) => t.explain), []); // 匹配键是括号前的部分
  assert.deepEqual(termsInText(terms, 'GDP'), [terms[1]]);
  assert.deepEqual(termsInText(terms, ''), []);
  assert.deepEqual(termsInText(terms, undefined), []);
  assert.deepEqual(termsInText(null, '文字'), []);
  // 空匹配键的术语不会匹配所有文字
  assert.deepEqual(termsInText([{ term: '   ', explain: 'x' }], '任何文字'), []);
});

// 按数组顺序给页编收到的先后序号
const seqOf = (ids) => new Map(ids.map((id, i) => [id, i + 1]));

test('chapterEnded 条件 1：可见页里有本章已知的最后一页，且更靠后章节的页在它之后才加载', () => {
  const pages = map({
    [CH3]: [pg(CH3, 0), pg(CH3, 100), pg(CH3, 200)],
    [CH4]: [pg(CH4, 0)],
  });
  const pageSeq = seqOf([pg(CH3, 0), pg(CH3, 100), pg(CH3, 200), pg(CH4, 0)]);
  const args = { chapterId: CH3, pagesByChapter: pages, prevChapterId: null, pageSeq };
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH3, 200)] }), true);
  // 看的是倒数第二页：没到
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH3, 100)] }), false);
  // 最后一页可见，但后面没有加载别的章节：不知道这是不是真的最后一页
  const only = map({ [CH3]: [pg(CH3, 0), pg(CH3, 200)] });
  assert.equal(chapterEnded({ ...args, pagesByChapter: only, visiblePageIds: [pg(CH3, 200)] }), false);
  // 更靠前的章节加载了不算
  const earlier = map({ [CH3]: [pg(CH3, 0), pg(CH3, 200)], 'Section0002.xhtml': [pg('Section0002.xhtml', 0)] });
  const earlierSeq = seqOf([pg(CH3, 0), pg(CH3, 200), pg('Section0002.xhtml', 0)]);
  assert.equal(chapterEnded({ ...args, pagesByChapter: earlier, pageSeq: earlierSeq, visiblePageIds: [pg(CH3, 200)] }), false);
  // 没有收到顺序的信息时不按这一条判断
  assert.equal(chapterEnded({ ...args, pageSeq: undefined, visiblePageIds: [pg(CH3, 200)] }), false);
});

test('chapterEnded 条件 1：后面章节的页比本章最后一页加载得早（之前跳到过后面），不算读到章末', () => {
  const pages = map({
    [CH3]: [pg(CH3, 0), pg(CH3, 100)],
    [CH10]: [pg(CH10, 0), pg(CH10, 100)],
  });
  // 先看了第 10 章，又回到第 3 章；快速翻页时第 3 章后面的页还没加载，可见页正好是已知的最后一页
  const pageSeq = seqOf([pg(CH10, 0), pg(CH10, 100), pg(CH3, 0), pg(CH3, 100)]);
  const args = { chapterId: CH3, pagesByChapter: pages, prevChapterId: null, pageSeq };
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH3, 100)] }), false);
});

test('chapterEnded 条件 2：可见页里同时有本章和更靠后章节的页', () => {
  const args = { chapterId: CH3, pagesByChapter: new Map(), prevChapterId: null };
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH3, 200), pg(CH4, 0)] }), true);
  // 同时有本章和更靠前的章节：不算
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg('Section0002.xhtml', 0), pg(CH3, 0)] }), false);
  // 只有靠后章节的页，没有本章的页：条件 2 不成立
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH4, 0)] }), false);
});

test('chapterEnded 条件 3：离开时在本章已知的最后一页，现在翻进了后面的章节', () => {
  const args = { chapterId: CH3, pagesByChapter: new Map(), prevLeftAtEnd: true };
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH4, 0)], prevChapterId: CH3 }), true);
  // 章节按数字比较：第 10 章在第 3 章之后
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH10, 0)], prevChapterId: CH3 }), true);
});

test('chapterEnded 条件 3：离开时不在最后一页（从目录跳到后面的章节），不算读完', () => {
  const args = { chapterId: CH3, pagesByChapter: new Map(), prevChapterId: CH3 };
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH10, 0)], prevLeftAtEnd: false }), false);
  // 没传 prevLeftAtEnd 时按 false 处理
  assert.equal(chapterEnded({ ...args, visiblePageIds: [pg(CH10, 0)] }), false);
});

test('lastPageOf：某一章按书序排最后的页，没有时返回 null', () => {
  const pages = map({ [CH3]: [pg(CH3, 200), pg(CH3, 0), 'bad'] });
  assert.equal(lastPageOf(pages, CH3), pg(CH3, 200));
  assert.equal(lastPageOf(pages, CH4), null);
  assert.equal(lastPageOf(null, CH3), null);
  assert.equal(lastPageOf(pages, null), null);
});

test('chapterEnded 不成立的情况：跳回前面的章、上一章不是它、没有可见页、参数缺失', () => {
  const args = { pagesByChapter: new Map(), prevLeftAtEnd: true };
  // 从第 4 章跳回第 3 章：对第 4 章来说当前章节在它之前
  assert.equal(chapterEnded({ ...args, chapterId: CH4, visiblePageIds: [pg(CH3, 0)], prevChapterId: CH4 }), false);
  // 上一次所在的章不是它
  assert.equal(chapterEnded({ ...args, chapterId: CH3, visiblePageIds: [pg(CH4, 0)], prevChapterId: 'Section0002.xhtml' }), false);
  assert.equal(chapterEnded({ ...args, chapterId: CH3, visiblePageIds: [pg(CH4, 0)], prevChapterId: null }), false);
  assert.equal(chapterEnded({ ...args, chapterId: CH3, visiblePageIds: [], prevChapterId: CH3 }), false);
  assert.equal(chapterEnded({ chapterId: CH3, visiblePageIds: ['bad'], prevChapterId: CH3 }), false);
  assert.equal(chapterEnded({ chapterId: null, visiblePageIds: [pg(CH4, 0)], prevChapterId: CH3 }), false);
  assert.equal(chapterEnded({ chapterId: CH3 }), false);
});

test('latestSummary：rolling 和 checklist 里 at 较新的那个，统一成同一种结构', () => {
  const checklist = {
    overview: '概要',
    checklist: [{ point: '清单条目', paragraphIds: ['p1', 'p2'] }],
    covered: ['甲', '乙'],
    chapterEnd: true,
    at: 200,
  };
  const rolling = { points: [{ point: '滚动条目', ids: ['p3'] }], covered: ['甲'], at: 100 };

  assert.deepEqual(latestSummary({ rolling, checklist }), {
    kind: 'checklist',
    points: [{ point: '清单条目', ids: ['p1', 'p2'] }],
    covered: ['甲', '乙'],
    chapterEnd: true,
    overview: '概要',
    at: 200,
  });
  assert.deepEqual(latestSummary({ rolling: { ...rolling, at: 300 }, checklist }), {
    kind: 'rolling',
    points: [{ point: '滚动条目', ids: ['p3'] }],
    covered: ['甲'],
    chapterEnd: false,
    overview: '',
    at: 300,
  });
  // 只有一个时就是它；时间相同取清单
  assert.equal(latestSummary({ rolling, checklist: null }).kind, 'rolling');
  assert.equal(latestSummary({ rolling: null, checklist }).kind, 'checklist');
  assert.equal(latestSummary({ rolling: { ...rolling, at: 200 }, checklist }).kind, 'checklist');
});

test('latestSummary：两个都没有时返回 null；旧清单没有 covered 和 chapterEnd 时给默认值', () => {
  assert.equal(latestSummary({ rolling: null, checklist: null }), null);
  assert.equal(latestSummary({}), null);
  assert.equal(latestSummary(null), null);
  const legacy = latestSummary({ checklist: { overview: 'o', checklist: [{ point: 'p', paragraphIds: [] }], at: 5 } });
  assert.equal(legacy.kind, 'checklist');
  assert.deepEqual(legacy.covered, []);
  assert.equal(legacy.chapterEnd, false);
  // 条目坏数据被跳过，不报错
  const dirty = latestSummary({ rolling: { points: [null, { point: 3 }, { point: 'ok', ids: 'x' }], covered: ['a', 1], at: 1 } });
  assert.deepEqual(dirty.points, [{ point: 'ok', ids: [] }]);
  assert.deepEqual(dirty.covered, ['a']);
});

test('uncoveredPoints：summary 为 null 时全部返回，否则只返回文字不在 covered 里的', () => {
  const seen = [{ point: '甲', ids: ['p1'] }, { point: '乙', ids: ['p2'] }, { point: '丙', ids: ['p3'] }];
  assert.deepEqual(uncoveredPoints(seen, null), seen);
  assert.notEqual(uncoveredPoints(seen, null), seen); // 返回的是副本
  assert.deepEqual(uncoveredPoints(seen, { covered: ['甲', '丙', '不存在'] }), [seen[1]]);
  assert.deepEqual(uncoveredPoints(seen, { covered: [] }), seen);
  assert.deepEqual(uncoveredPoints(seen, { covered: ['甲', '乙', '丙'] }), []);
  assert.deepEqual(uncoveredPoints([], null), []);
  assert.deepEqual(uncoveredPoints(undefined, null), []);
});

// 整理触发：阈值 8、章末最少 3 条（严格大于）
const base = { checklist: null, ended: false, isCurrent: true, seenCount: 0, uncoveredCount: 0, minPoints: 3, mergeThreshold: 8 };

test('nextConsolidation 中途整理：只对当前章，未覆盖的要点不到 8 条时不触发', () => {
  assert.equal(nextConsolidation({ ...base, seenCount: 7, uncoveredCount: 7 }), null);
  assert.equal(nextConsolidation({ ...base, seenCount: 8, uncoveredCount: 8 }), 'merge');
  assert.equal(nextConsolidation({ ...base, seenCount: 20, uncoveredCount: 12 }), 'merge');
  // 只对当前章
  assert.equal(nextConsolidation({ ...base, isCurrent: false, seenCount: 8, uncoveredCount: 8 }), null);
});

test('nextConsolidation 中途整理：失败后要等未覆盖数量增加才再试', () => {
  const s = { ...base, seenCount: 9, uncoveredCount: 9 };
  assert.equal(nextConsolidation({ ...s, mergeFailedAt: 9 }), null);
  assert.equal(nextConsolidation({ ...s, mergeFailedAt: 10 }), null);
  assert.equal(nextConsolidation({ ...s, mergeFailedAt: 8 }), 'merge');
  assert.equal(nextConsolidation({ ...s, mergeFailedAt: null }), 'merge');
});

test('nextConsolidation 章末整理：读到结尾且看过的要点严格多于 3 条', () => {
  assert.equal(nextConsolidation({ ...base, ended: true, seenCount: 4, uncoveredCount: 4 }), 'end');
  assert.equal(nextConsolidation({ ...base, ended: true, seenCount: 3, uncoveredCount: 3 }), null);
  assert.equal(nextConsolidation({ ...base, ended: true, seenCount: 0 }), null);
  // 没读到结尾就不做章末整理
  assert.equal(nextConsolidation({ ...base, ended: false, seenCount: 5, uncoveredCount: 5 }), null);
  // 上一章（不是当前章）读完了也要整理
  assert.equal(nextConsolidation({ ...base, ended: true, isCurrent: false, seenCount: 6, uncoveredCount: 6 }), 'end');
  // 章末整理优先于中途整理
  assert.equal(nextConsolidation({ ...base, ended: true, seenCount: 12, uncoveredCount: 12 }), 'end');
});

test('nextConsolidation 章末整理失败后不再自动重试；已有章末清单后什么都不做', () => {
  const s = { ...base, ended: true, seenCount: 6, uncoveredCount: 6 };
  assert.equal(nextConsolidation({ ...s, endFailed: true }), null);
  // 章末失败后，当前章未覆盖的要点够多时仍可以做中途整理
  assert.equal(nextConsolidation({ ...s, seenCount: 10, uncoveredCount: 10, endFailed: true }), 'merge');
  // 已有章末清单：之后不再整理，不管要点有多少
  const done = { checklist: { chapterEnd: true } };
  assert.equal(nextConsolidation({ ...s, ...done }), null);
  assert.equal(nextConsolidation({ ...base, ...done, seenCount: 30, uncoveredCount: 30 }), null);
  // 手动生成的清单（chapterEnd 为 false）不挡后面的自动整理
  const manual = { checklist: { chapterEnd: false } };
  assert.equal(nextConsolidation({ ...s, ...manual }), 'end');
  assert.equal(nextConsolidation({ ...base, ...manual, seenCount: 8, uncoveredCount: 8 }), 'merge');
});

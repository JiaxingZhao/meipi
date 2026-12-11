import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SUITABILITY_PROMPT,
  normalizeBookInfo,
  cleanTitle,
  pickSample,
  buildSuitabilityMessage,
  validateSuitability,
  normalizeBookRecord,
  bookAuto,
} from '../src/lib/suitability.js';
import { parseModelJson } from '../src/lib/validate.js';
import { BOOK_INFO_LIMITS, bookStateKey, sessionKey, STORAGE_PREFIX } from '../src/lib/config.js';

// ---------- 提示词 ----------

test('提示词：固定的文字，有小写的 json（通义千问的 JSON 模式要求），写明拿不准时判断为适合', () => {
  assert.equal(typeof SUITABILITY_PROMPT, 'string');
  assert.ok(SUITABILITY_PROMPT.includes('json'));
  assert.ok(SUITABILITY_PROMPT.includes('拿不准时判断为适合'));
  // 不拼变量：没有模板占位
  assert.ok(!SUITABILITY_PROMPT.includes('${'));
});

test('提示词：适合和不适合两类都列出，包含用户要求的几类书', () => {
  const [suitable, unsuitable] = ['适合：', '不适合：'].map((head) => SUITABILITY_PROMPT.split('\n').find((l) => l.startsWith(head)));
  assert.ok(suitable && unsuitable);
  for (const word of ['商业管理', '投资理财', '心理', '自我提升', '方法论', '科普', '社科', '教材', '以论证为主的历史书']) {
    assert.ok(suitable.includes(word), word);
  }
  for (const word of ['小说', '散文', '诗歌', '剧本', '漫画', '绘本', '图册', '摄影集', '词典', '菜谱', '手册', '题库', '传记', '回忆录']) {
    assert.ok(unsuitable.includes(word), word);
  }
});

test('提示词：示例输出能被校验接受，三个字段都在', () => {
  const example = /只输出 json：(\{.*\})/.exec(SUITABILITY_PROMPT);
  assert.ok(example);
  const parsed = parseModelJson(example[1]);
  assert.equal(parsed.ok, true);
  const v = validateSuitability(parsed.value);
  assert.equal(v.suitable, true);
  assert.ok(v.kind.length > 0 && v.reason.length > 0);
});

// ---------- 按书记录的存储 key ----------

test('bookStateKey：以存储前缀开头，后面是 book:书 key，和 session 的前缀不冲突', () => {
  assert.equal(bookStateKey('abc123'), 'dra:v1:book:abc123');
  assert.ok(bookStateKey('abc').startsWith(STORAGE_PREFIX));
  // 侧边栏判断"以前分析过"时按 sessionKey(书 key, '') 的前缀找 session，按书记录的 key 不能落在这个前缀下
  assert.ok(!bookStateKey('abc').startsWith(sessionKey('abc', '')));
  assert.ok(sessionKey('abc', 'Section1.xhtml').startsWith(sessionKey('abc', '')));
});

// ---------- normalizeBookInfo ----------

test('normalizeBookInfo：只留四个字符串字段，去掉首尾空白，别的字段丢掉', () => {
  const info = normalizeBookInfo({ title: ' 黑天鹅 ', author: '塔勒布', category: '心理学', intro: '简介', authorInfo: '作者介绍', secret: 'x' });
  assert.deepEqual(info, { title: '黑天鹅', author: '塔勒布', category: '心理学', intro: '简介' });
  assert.deepEqual(Object.keys(info), ['title', 'author', 'category', 'intro']);
});

test('normalizeBookInfo：不是字符串的字段当空串，四项都空或者不是普通对象时返回 null', () => {
  assert.deepEqual(normalizeBookInfo({ title: 5, author: '塔勒布', category: null, intro: {} }), { title: '', author: '塔勒布', category: '', intro: '' });
  for (const bad of [null, undefined, 'x', 5, [], [{ title: 'x' }], {}, { title: ' ', author: '', category: 1, intro: [] }]) {
    assert.equal(normalizeBookInfo(bad), null, JSON.stringify(bad));
  }
});

test('normalizeBookInfo：按 BOOK_INFO_LIMITS 截断各个字段，按字符数不拆代理对', () => {
  const info = normalizeBookInfo({ title: 't'.repeat(300), author: 'a'.repeat(300), category: 'c'.repeat(300), intro: 'i'.repeat(900) });
  assert.deepEqual({ title: info.title.length, author: info.author.length, category: info.category.length, intro: info.intro.length }, BOOK_INFO_LIMITS);
  assert.equal(normalizeBookInfo({ intro: '😀'.repeat(600) }).intro, '😀'.repeat(BOOK_INFO_LIMITS.intro));
  // 刚好在上限上不截
  assert.equal(normalizeBookInfo({ category: 'c'.repeat(BOOK_INFO_LIMITS.category) }).category.length, BOOK_INFO_LIMITS.category);
});

// ---------- cleanTitle ----------

test('cleanTitle：去掉书名后面的站点后缀', () => {
  assert.equal(cleanTitle('以交易为生II：卖出的艺术（珍藏版） - 得到APP'), '以交易为生II：卖出的艺术（珍藏版）');
  assert.equal(cleanTitle('黑天鹅 – 得到APP'), '黑天鹅');
  assert.equal(cleanTitle('黑天鹅—得到APP'), '黑天鹅');
  assert.equal(cleanTitle('黑天鹅 | 得到'), '黑天鹅');
  assert.equal(cleanTitle('黑天鹅｜得到电子书'), '黑天鹅');
  assert.equal(cleanTitle('  黑天鹅  -  得到App  '), '黑天鹅');
});

test('cleanTitle：没有后缀的不动，书名里的"得到"和别的横线不动，不是字符串返回空串', () => {
  assert.equal(cleanTitle('黑天鹅'), '黑天鹅');
  assert.equal(cleanTitle('  黑天鹅  '), '黑天鹅');
  assert.equal(cleanTitle('如何得到想要的 - 第二版'), '如何得到想要的 - 第二版');
  assert.equal(cleanTitle('人生的意义 - 得到答案'), '人生的意义 - 得到答案');
  assert.equal(cleanTitle('得到 - 一本书'), '得到 - 一本书');
  assert.equal(cleanTitle(''), '');
  for (const bad of [null, undefined, 5, {}, []]) assert.equal(cleanTitle(bad), '');
});

// ---------- pickSample ----------

const para = (text, kind = 'text') => ({ kind, text });
const pg = (chars, images = 0) => ({ pageId: `p${chars}-${images}`, chars, images });

test('pickSample：统计所有章的页数、字数、图片数，正文取字数最多的那一章', () => {
  const short = { paragraphs: [para('短章的正文。')], pages: [pg(100, 1)] };
  const long = { paragraphs: [para('长章第一段，字比较多一些。'), para('长章第二段。')], pages: [pg(300, 2), pg(250, 0)] };
  const mid = { paragraphs: [para('中等长度的一章。')], pages: [pg(150)] };
  const r = pickSample([short, long, mid]);
  assert.deepEqual(r, { text: '长章第一段，字比较多一些。\n长章第二段。', pages: 4, chars: 800, images: 3 });
});

test('pickSample：按顺序拼 text 和 heading 段落，换行分隔，别的 kind、空文字的段落不要', () => {
  const chapter = {
    paragraphs: [para('第一章', 'heading'), para('正文一。'), para('图', 'image'), para('   '), para('正文二。'), { kind: 'text' }, null, 'x'],
    pages: [pg(50)],
  };
  assert.equal(pickSample([chapter]).text, '第一章\n正文一。\n正文二。');
});

test('pickSample：总长不超过 maxChars（含换行），最后一段放不下就截断', () => {
  const chapter = { paragraphs: [para('一二三四五'), para('六七八九十'), para('甲乙丙丁戊')], pages: [pg(15)] };
  assert.equal(pickSample([chapter], 5).text, '一二三四五');
  assert.equal(pickSample([chapter], 6).text, '一二三四五'); // 加上换行后只剩 0 个字，不留空行
  assert.equal(pickSample([chapter], 7).text, '一二三四五\n六');
  assert.equal(pickSample([chapter], 11).text, '一二三四五\n六七八九十');
  assert.equal(pickSample([chapter], 12).text, '一二三四五\n六七八九十');
  assert.equal(pickSample([chapter], 13).text, '一二三四五\n六七八九十\n甲');
  assert.equal(pickSample([chapter], 100).text, '一二三四五\n六七八九十\n甲乙丙丁戊');
  assert.equal(pickSample([chapter], 3).text, '一二三');
  for (const n of [3, 5, 6, 7, 11, 12, 13, 100]) assert.ok(Array.from(pickSample([chapter], n).text).length <= n, String(n));
  // 默认 600 字
  const big = { paragraphs: [para('字'.repeat(400)), para('字'.repeat(400))], pages: [pg(800)] };
  assert.equal(Array.from(pickSample([big]).text).length, 600);
  // 截断按字符，不把代理对截成两半
  const emoji = { paragraphs: [para('😀'.repeat(10))], pages: [pg(10)] };
  assert.equal(pickSample([emoji], 4).text, '😀😀😀😀');
});

test('pickSample：字数一样多时取前面的章；页统计不影响选章', () => {
  const a = { paragraphs: [para('甲章内容')], pages: [pg(999)] };
  const b = { paragraphs: [para('乙章内容')], pages: [pg(1)] };
  assert.equal(pickSample([a, b]).text, '甲章内容');
  assert.equal(pickSample([b, a]).text, '乙章内容');
});

test('pickSample：只有图片的书（没有正文段落）文字为空，页统计照常', () => {
  const comic = { paragraphs: [], pages: [pg(0, 1), pg(3, 1), pg(0, 2)] };
  assert.deepEqual(pickSample([comic]), { text: '', pages: 3, chars: 3, images: 4 });
});

test('pickSample：输入不合法时返回空串和 0，不抛异常', () => {
  const empty = { text: '', pages: 0, chars: 0, images: 0 };
  for (const bad of [null, undefined, 'x', 5, {}, []]) assert.deepEqual(pickSample(bad), empty);
  assert.deepEqual(pickSample([null, 'x', 5, {}, { paragraphs: 'x', pages: 'y' }]), empty);
  // 单个坏项不影响别的
  const r = pickSample([{ paragraphs: [para('正文')], pages: [pg(2), null, 'x', { chars: 'a', images: -1 }, { chars: NaN }] }]);
  assert.equal(r.text, '正文');
  assert.equal(r.chars, 2);
  assert.equal(r.images, 0);
  assert.equal(r.pages, 3); // 三个对象，null 和字符串不算页
  // maxChars 不合法时没有文字，统计照常
  const chapter = { paragraphs: [para('正文')], pages: [pg(2)] };
  for (const n of [0, -1, NaN, 'x', null]) assert.deepEqual(pickSample([chapter], n), { text: '', pages: 1, chars: 2, images: 0 });
});

// ---------- buildSuitabilityMessage ----------

test('buildSuitabilityMessage：每项一行，格式固定', () => {
  const sample = { text: '第一段。\n第二段。', pages: 9, chars: 3200, images: 4 };
  const msg = buildSuitabilityMessage({ title: '黑天鹅', author: '【美】塔勒布', category: '心理学', intro: '一本讲不确定性的书。', sample });
  assert.equal(
    msg,
    ['书名：黑天鹅', '作者：【美】塔勒布', '得到的分类：心理学', '简介：一本讲不确定性的书。', '已加载：9 页，共 3200 字，图片 4 张', '正文节选：', '第一段。\n第二段。'].join('\n'),
  );
});

test('buildSuitabilityMessage：空的项整行不写', () => {
  assert.equal(buildSuitabilityMessage({ title: '黑天鹅' }), '书名：黑天鹅');
  assert.equal(buildSuitabilityMessage({ title: '黑天鹅', author: '  ', category: '', intro: null, sample: null }), '书名：黑天鹅');
  // 没有书籍信息：只有书名和正文
  const sample = { text: '正文。', pages: 2, chars: 100, images: 0 };
  assert.equal(buildSuitabilityMessage({ title: '黑天鹅', sample }), ['书名：黑天鹅', '已加载：2 页，共 100 字，图片 0 张', '正文节选：', '正文。'].join('\n'));
  // 没有正文：不写"正文节选"，统计还在
  assert.equal(
    buildSuitabilityMessage({ title: '漫画', sample: { text: '', pages: 5, chars: 20, images: 9 } }),
    ['书名：漫画', '已加载：5 页，共 20 字，图片 9 张'].join('\n'),
  );
  assert.equal(buildSuitabilityMessage({ title: '漫画', sample: { text: '  \n ', pages: 0, chars: 0, images: 0 } }), '书名：漫画');
  // 什么都没有
  assert.equal(buildSuitabilityMessage({}), '');
  assert.equal(buildSuitabilityMessage(), '');
  assert.equal(buildSuitabilityMessage({ title: 5, author: {}, sample: 'x' }), '');
});

test('buildSuitabilityMessage：简介里的 ** 去掉，换行合成空格，每项仍是一行', () => {
  const msg = buildSuitabilityMessage({ title: '书', intro: '**核心观点**：\n第一，**不确定** 很重要。\n\n第二，别预测。' });
  assert.equal(msg, '书名：书\n简介：核心观点： 第一，不确定 很重要。 第二，别预测。');
  assert.ok(!msg.includes('**'));
  assert.equal(msg.split('\n').length, 2);
  // 书名里的换行也不会把一行拆开
  assert.equal(buildSuitabilityMessage({ title: '上\n下' }), '书名：上 下');
});

// ---------- validateSuitability ----------

test('validateSuitability：合法的返回 { suitable, kind, reason }，字符串去掉首尾空白', () => {
  assert.deepEqual(validateSuitability({ suitable: true, kind: ' 投资 ', reason: '讲方法的书' }), { suitable: true, kind: '投资', reason: '讲方法的书' });
  assert.deepEqual(validateSuitability({ suitable: false, kind: '小说', reason: '以情节为主' }), { suitable: false, kind: '小说', reason: '以情节为主' });
  // 多余的字段丢掉，缺 kind、reason 或类型不对时是空串
  assert.deepEqual(validateSuitability({ suitable: true, extra: 1 }), { suitable: true, kind: '', reason: '' });
  assert.deepEqual(validateSuitability({ suitable: false, kind: 5, reason: null }), { suitable: false, kind: '', reason: '' });
  assert.deepEqual(validateSuitability({ suitable: true, kind: ['a'], reason: {} }), { suitable: true, kind: '', reason: '' });
});

test('validateSuitability：不是普通对象、suitable 不是布尔值时返回 null', () => {
  for (const bad of [null, undefined, 'x', 5, true, [], [{ suitable: true }]]) assert.equal(validateSuitability(bad), null);
  for (const suitable of [undefined, null, 'true', 'false', 1, 0, {}, []]) {
    assert.equal(validateSuitability({ suitable, kind: '投资', reason: '好' }), null, String(suitable));
  }
});

test('validateSuitability：kind 截到 12 个字符，reason 截到 60 个字符，按字符数不拆代理对', () => {
  const v = validateSuitability({ suitable: true, kind: '一二三四五六七八九十甲乙丙丁', reason: '字'.repeat(80) });
  assert.equal(v.kind, '一二三四五六七八九十甲乙');
  assert.equal(Array.from(v.reason).length, 60);
  const exact = validateSuitability({ suitable: true, kind: 'k'.repeat(12), reason: 'r'.repeat(60) });
  assert.equal(exact.kind.length, 12);
  assert.equal(exact.reason.length, 60);
  const emoji = validateSuitability({ suitable: true, kind: '😀'.repeat(20), reason: '' });
  assert.equal(emoji.kind, '😀'.repeat(12));
});

test('validateSuitability：能接住模型常见的输出写法（经 parseModelJson 解析）', () => {
  const plain = parseModelJson('{"suitable":false,"kind":"漫画","reason":"以图片为主"}');
  assert.deepEqual(validateSuitability(plain.value), { suitable: false, kind: '漫画', reason: '以图片为主' });
  const fenced = parseModelJson('```json\n{"suitable":true,"kind":"投资","reason":"讲方法"}\n```');
  assert.deepEqual(validateSuitability(fenced.value), { suitable: true, kind: '投资', reason: '讲方法' });
  // 返回的是数组或标量时不合法
  assert.equal(validateSuitability(parseModelJson('[true]').value), null);
  assert.equal(validateSuitability(parseModelJson('"适合"').value), null);
});

// ---------- normalizeBookRecord ----------

test('normalizeBookRecord：raw 不是对象时是 { auto: null, judge: null, retry: false }', () => {
  const empty = { auto: null, judge: null, retry: false };
  for (const bad of [undefined, null, 'x', 5, true, [], [{ auto: true }]]) assert.deepEqual(normalizeBookRecord(bad), empty);
  assert.deepEqual(normalizeBookRecord({}), empty);
});

test('normalizeBookRecord：auto 只认 true、false，别的当 null', () => {
  assert.equal(normalizeBookRecord({ auto: true }).auto, true);
  assert.equal(normalizeBookRecord({ auto: false }).auto, false);
  for (const bad of [undefined, null, 'true', 'false', 1, 0, {}, []]) assert.equal(normalizeBookRecord({ auto: bad }).auto, null, String(bad));
});

test('normalizeBookRecord：judge 完整时原样整理，source 只认 model 和 existing，at 不是有限数时为 0', () => {
  const full = { suitable: false, kind: '小说', reason: '以情节为主', at: 1700000000000, source: 'model' };
  assert.deepEqual(normalizeBookRecord({ auto: null, judge: full }), { auto: null, judge: full, retry: false });
  assert.deepEqual(normalizeBookRecord({ auto: true, judge: { ...full, suitable: true, source: 'existing' } }).judge, { ...full, suitable: true, source: 'existing' });
  for (const source of [undefined, null, 'other', 1, {}, '']) assert.equal(normalizeBookRecord({ judge: { ...full, source } }).judge.source, 'model', String(source));
  for (const at of [undefined, null, '123', NaN, Infinity, -Infinity, {}]) assert.equal(normalizeBookRecord({ judge: { ...full, at } }).judge.at, 0, String(at));
  assert.equal(normalizeBookRecord({ judge: { ...full, at: 0 } }).judge.at, 0);
  // kind、reason 不是字符串时当空串，过长的截断，多余的字段丢掉
  const dirty = normalizeBookRecord({ judge: { suitable: true, kind: 5, reason: '字'.repeat(100), at: 5, source: 'model', extra: 1 } }).judge;
  assert.deepEqual(Object.keys(dirty).sort(), ['at', 'kind', 'reason', 'source', 'suitable']);
  assert.equal(dirty.kind, '');
  assert.equal(Array.from(dirty.reason).length, 60);
});

test('normalizeBookRecord：judge 的 suitable 不是布尔值，或 judge 不是对象时，整个 judge 为 null，auto 照常保留', () => {
  for (const suitable of [undefined, null, 'true', 1, 0, {}]) {
    assert.deepEqual(normalizeBookRecord({ auto: true, judge: { suitable, kind: '投资', at: 1, source: 'model' } }), { auto: true, judge: null, retry: false }, String(suitable));
  }
  for (const judge of [undefined, null, 'x', 5, true, [], [{ suitable: true }]]) {
    assert.deepEqual(normalizeBookRecord({ auto: false, judge }), { auto: false, judge: null, retry: false });
  }
});

test('normalizeBookRecord：整理的结果再整理一次不变', () => {
  const once = normalizeBookRecord({ auto: false, judge: { suitable: true, kind: '投资', reason: '好', at: 9, source: 'existing' } });
  assert.deepEqual(normalizeBookRecord(once), once);
});

test('normalizeBookRecord：retry 只认 true，有判断结果时总是 false', () => {
  assert.equal(normalizeBookRecord({ retry: true }).retry, true);
  assert.equal(normalizeBookRecord({ auto: false, retry: true }).retry, true);
  for (const bad of [undefined, null, 'true', 1, {}, []]) assert.equal(normalizeBookRecord({ retry: bad }).retry, false, String(bad));
  const judged = normalizeBookRecord({ retry: true, judge: { suitable: false, kind: '小说', reason: '', at: 1, source: 'model' } });
  assert.equal(judged.retry, false);
  assert.equal(judged.judge.suitable, false);
  // 判断失败过的书仍然算还没判断
  assert.equal(bookAuto(normalizeBookRecord({ retry: true }), true), null);
});

// ---------- bookAuto ----------

const judged = (suitable) => ({ auto: null, judge: { suitable, kind: '', reason: '', at: 1, source: 'model' } });
const manual = (auto, judge = null) => ({ auto, judge });

test('bookAuto：用户手动设过的优先，不管全局设置和判断结果', () => {
  assert.equal(bookAuto(manual(true), true), true);
  assert.equal(bookAuto(manual(false), true), false);
  assert.equal(bookAuto(manual(true), false), true); // 手动打开压过全局关闭
  assert.equal(bookAuto(manual(false), false), false);
  assert.equal(bookAuto(manual(true, judged(false).judge), true), true); // 判断为不适合，用户点了"仍然分析"
  assert.equal(bookAuto(manual(false, judged(true).judge), true), false);
});

test('bookAuto：没手动设过，全局设置不是 true 时不分析（旧设置里关掉过自动分析的），也不用判断', () => {
  for (const globalAuto of [false, undefined, null, 0, 'true']) {
    assert.equal(bookAuto({ auto: null, judge: null }, globalAuto), false, String(globalAuto));
    assert.equal(bookAuto(judged(true), globalAuto), false, String(globalAuto));
  }
});

test('bookAuto：没手动设过、全局开着：按判断结果；还没判断返回 null', () => {
  assert.equal(bookAuto(judged(true), true), true);
  assert.equal(bookAuto(judged(false), true), false);
  assert.equal(bookAuto({ auto: null, judge: null }, true), null);
});

test('bookAuto：记录缺失或不完整时按没有处理，不抛异常', () => {
  assert.equal(bookAuto(null, true), null);
  assert.equal(bookAuto(undefined, true), null);
  assert.equal(bookAuto({}, true), null);
  assert.equal(bookAuto(null, false), false);
  assert.equal(bookAuto({ auto: 'true', judge: { suitable: 'yes' } }, true), null);
  assert.equal(bookAuto(normalizeBookRecord({ auto: 'x', judge: { suitable: 1 } }), true), null);
});

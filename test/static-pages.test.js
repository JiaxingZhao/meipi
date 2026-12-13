import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { MSG, BOOK_INFO_LIMITS } from '../src/lib/config.js';

// static-pages.js 是跑在页面主环境的 classic script，不能 import。用 node:vm 在假的页面环境里执行：
// 假的 document.querySelector 返回带 __vue__ 链的假元素，window 记录 postMessage 和监听函数，
// setInterval 只记下回调，由测试手动触发。
const read = (name) => readFileSync(new URL(`../src/content/${name}`, import.meta.url), 'utf8');
const source = read('static-pages.js');
const ORIGIN = 'https://www.dedao.cn';
const HREF = `${ORIGIN}/ebook/reader?id=abc`;

// vm 里创建的数组和对象的原型与本环境不同，比较前先复制成本环境的对象。
const plain = (v) => structuredClone(v);

const row = (cid, pageNum, startOffset, endOffset, extra = {}) => ({ cid, pageNum, startOffset, endOffset, ...extra });
const sampleTable = () => [row('Section1.xhtml', 1, 0, 99), row('Section1.xhtml', 2, 100, -1), row('Section2.xhtml', 3, 0, -1)];

// 一串 Vue 实例：最里面的 vm 往上 depth 层才是带 store 的那个。
function vmChain(depth, pages) {
  let vm = { store: { staticPages: pages } };
  for (let i = 0; i < depth; i++) vm = { $parent: vm };
  return vm;
}
// 一个元素，自己带 __vue__（vm 为 null 时不带），可以有父元素。
function el(vm, parentElement = null) {
  const node = { parentElement };
  if (vm) node.__vue__ = vm;
  return node;
}

// elements：选择器 -> 元素，可以在测试里随时改。返回环境和各种记录。
function load(elements) {
  const posted = [];
  const listeners = [];
  const timers = [];
  const location = { href: HREF, origin: ORIGIN };
  const window = {
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
    addEventListener(type, fn) {
      listeners.push({ type, fn });
    },
  };
  const sandbox = {
    window,
    location,
    document: { querySelector: (selector) => (elements[selector] === undefined ? null : elements[selector]) },
    setInterval(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
  };
  const keysBefore = Object.keys(sandbox);
  runInNewContext(source, sandbox, { filename: 'static-pages.js' });
  const tick = () => timers.forEach((t) => t.fn());
  const request = (event = {}) => {
    const e = { source: window, origin: ORIGIN, data: { source: 'dra-static-pages-request' }, ...event };
    listeners.filter((l) => l.type === 'message').forEach((l) => l.fn(e));
  };
  return { sandbox, keysBefore, posted, listeners, timers, location, window, tick, request };
}

const READER = '.iget-reader-book';
const FOOTER = '.iget-reader-footer-pages';

test('static-pages.js 是 classic script：不用 import/export，沙箱全局上不留任何新东西', () => {
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
  const env = load({});
  assert.deepEqual(Object.keys(env.sandbox), env.keysBefore);
});

test('找得到表时发出只含四个字段的数组，targetOrigin 是页面自己的 origin', () => {
  const table = sampleTable();
  table[0].extra = 'x';
  table[1].nested = { a: 1 };
  const env = load({ [READER]: el(vmChain(0, table)) });
  assert.equal(env.posted.length, 1);
  const { data, targetOrigin } = env.posted[0];
  assert.equal(targetOrigin, ORIGIN);
  assert.equal(data.source, 'dra-static-pages');
  assert.equal(data.href, HREF);
  assert.deepEqual(plain(data.pages), sampleTable());
  for (const p of data.pages) assert.deepEqual(Object.keys(p).sort(), ['cid', 'endOffset', 'pageNum', 'startOffset']);
});

test('只挂一个 message 监听和一个 2 秒的定时检查', () => {
  const env = load({ [READER]: el(vmChain(0, sampleTable())) });
  assert.deepEqual(env.listeners.map((l) => l.type), ['message']);
  assert.deepEqual(env.timers.map((t) => t.ms), [2000]);
});

test('Vue 实例可以在元素的祖先上，表可以在 $parent 链上最多 10 层以内的 store 里', () => {
  // 锚点元素自己没有 __vue__，往上找
  const wrapper = el(vmChain(0, sampleTable()));
  const anchor = el(null, el(null, wrapper));
  assert.equal(load({ [READER]: anchor }).posted.length, 1);
  // 第 10 层（自己算第 1 层）找得到，第 11 层找不到
  assert.equal(load({ [READER]: el(vmChain(9, sampleTable())) }).posted.length, 1);
  assert.equal(load({ [READER]: el(vmChain(10, sampleTable())) }).posted.length, 0);
});

test('第一个锚点读不到时用第二个锚点', () => {
  const env = load({ [READER]: el(vmChain(0, 'not-an-array')), [FOOTER]: el(vmChain(2, sampleTable())) });
  assert.equal(env.posted.length, 1);
  assert.equal(env.posted[0].data.pages.length, 3);
  const second = load({ [FOOTER]: el(vmChain(0, sampleTable())) });
  assert.equal(second.posted.length, 1);
});

test('签名不变时不重发，地址、项数、第一项、最后一项变了才重发', () => {
  const table = sampleTable();
  const elements = { [READER]: el(vmChain(0, table)) };
  const env = load(elements);
  assert.equal(env.posted.length, 1);
  env.tick();
  env.tick();
  assert.equal(env.posted.length, 1);
  // 表的内容没变但换了个新数组，签名一样，不重发
  elements[READER] = el(vmChain(0, sampleTable()));
  env.tick();
  assert.equal(env.posted.length, 1);
  // 地址变了
  env.location.href = `${ORIGIN}/ebook/reader?id=other`;
  env.tick();
  assert.equal(env.posted.length, 2);
  assert.equal(env.posted[1].data.href, `${ORIGIN}/ebook/reader?id=other`);
  // 项数变了
  elements[READER] = el(vmChain(0, [...sampleTable(), row('Section3.xhtml', 4, 0, -1)]));
  env.tick();
  assert.equal(env.posted.length, 3);
  // 第一项变了
  elements[READER] = el(vmChain(0, [row('Section0.xhtml', 1, 0, 9), ...sampleTable().slice(1), row('Section3.xhtml', 4, 0, -1)]));
  env.tick();
  assert.equal(env.posted.length, 4);
  // 最后一项的 endOffset 变了
  elements[READER] = el(vmChain(0, [row('Section0.xhtml', 1, 0, 9), ...sampleTable().slice(1), row('Section3.xhtml', 4, 0, 500)]));
  env.tick();
  assert.equal(env.posted.length, 5);
});

test('找不到 __vue__、store 或表时什么也不发，也不抛异常', () => {
  const cases = {
    没有元素: {},
    元素上没有__vue__: { [READER]: el(null, el(null)) },
    没有store: { [READER]: el({ $parent: { foo: 1 } }) },
    表不是数组: { [READER]: el({ store: { staticPages: { length: 3 } } }) },
    表是null: { [READER]: el({ store: { staticPages: null } }) },
    空表: { [READER]: el(vmChain(0, [])) },
    表里全是坏项: { [READER]: el(vmChain(0, [null, 'x', 5])) },
  };
  for (const [name, elements] of Object.entries(cases)) {
    const env = load(elements);
    env.tick();
    env.request();
    assert.equal(env.posted.length, 0, name);
  }
});

test('读取过程中抛异常（getter 抛错、querySelector 抛错）时不发，也不让异常冒出来', () => {
  const boom = { parentElement: null };
  Object.defineProperty(boom, '__vue__', {
    get() {
      throw new Error('boom');
    },
  });
  const env = load({ [READER]: boom });
  assert.doesNotThrow(() => env.tick());
  assert.doesNotThrow(() => env.request());
  assert.equal(env.posted.length, 0);

  const sandbox = {
    window: { postMessage() {}, addEventListener() {} },
    location: { href: HREF, origin: ORIGIN },
    document: {
      querySelector() {
        throw new Error('no document');
      },
    },
    setInterval() {},
  };
  assert.doesNotThrow(() => runInNewContext(source, sandbox));
});

test('表是后来才出现的：先找不到，出现后下一次检查就发', () => {
  const elements = {};
  const env = load(elements);
  env.tick();
  assert.equal(env.posted.length, 0);
  elements[READER] = el(vmChain(0, sampleTable()));
  env.tick();
  assert.equal(env.posted.length, 1);
});

test('收到请求消息时立刻重发一次，不看签名；来源不对的消息不理', () => {
  const env = load({ [READER]: el(vmChain(0, sampleTable())) });
  assert.equal(env.posted.length, 1);
  env.request();
  assert.equal(env.posted.length, 2);
  assert.deepEqual(plain(env.posted[1].data), plain(env.posted[0].data));
  env.request();
  assert.equal(env.posted.length, 3);
  // 不是从本窗口发来的、origin 不同、source 字段不对、没有 data，都不重发
  env.request({ source: {} });
  env.request({ source: null });
  env.request({ origin: 'https://evil.example' });
  env.request({ data: { source: 'something-else' } });
  env.request({ data: { source: 'dra-static-pages' } });
  env.request({ data: null });
  env.request({ data: 'dra-static-pages-request' });
  assert.equal(env.posted.length, 3);
});

test('消息名、消息类型和各种上限，在 static-pages.js、content.js、config.js、points.js 里是一致的', () => {
  const content = read('content.js');
  const grab = (text, name) => {
    const m = new RegExp(`const ${name} = '([^']+)'`).exec(text);
    return m ? m[1] : null;
  };
  const max = (text, name) => Number((new RegExp(`const ${name} = (\\d+)`).exec(text) || [])[1]);
  assert.equal(grab(source, 'SOURCE'), 'dra-static-pages');
  assert.equal(grab(source, 'REQUEST_SOURCE'), 'dra-static-pages-request');
  assert.equal(grab(content, 'STATIC_PAGES_SOURCE'), grab(source, 'SOURCE'));
  assert.equal(grab(content, 'STATIC_PAGES_REQUEST'), grab(source, 'REQUEST_SOURCE'));
  assert.equal(grab(source, 'INFO_SOURCE'), 'dra-book-info');
  assert.equal(grab(content, 'BOOK_INFO_SOURCE'), grab(source, 'INFO_SOURCE'));
  // content.js 里 MSG 的副本
  const copy = /MSG = \{[^}]*STATIC_PAGES: '([^']+)'/.exec(content);
  assert.ok(copy, 'content.js 的 MSG 里有 STATIC_PAGES');
  assert.equal(copy[1], MSG.STATIC_PAGES);
  const infoCopy = /MSG = \{[^}]*BOOK_INFO: '([^']+)'/.exec(content);
  assert.ok(infoCopy, 'content.js 的 MSG 里有 BOOK_INFO');
  assert.equal(infoCopy[1], MSG.BOOK_INFO);
  // 书籍信息各字段的字符数上限：content.js 里是副本，简介的上限 static-pages.js 里还有一份
  const limitsCopy = /const BOOK_INFO_MAX = \{([^}]*)\}/.exec(content);
  assert.ok(limitsCopy, 'content.js 里有 BOOK_INFO_MAX');
  const parsed = Object.fromEntries([...limitsCopy[1].matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(parsed, BOOK_INFO_LIMITS);
  assert.equal(max(source, 'INTRO_MAX'), BOOK_INFO_LIMITS.intro);
  // 项数上限
  const points = readFileSync(new URL('../src/lib/points.js', import.meta.url), 'utf8');
  assert.equal(max(content, 'STATIC_PAGES_MAX'), 20000);
  assert.equal(max(points, 'STATIC_PAGES_MAX'), max(content, 'STATIC_PAGES_MAX'));
});

// ---------- 书籍信息（bookDetail） ----------

// 带 store 的 Vue 实例，往上 depth 层。store 可以同时有 staticPages 和 bookDetail。
function vmWithStore(depth, store) {
  let vm = { store };
  for (let i = 0; i < depth; i++) vm = { $parent: vm };
  return vm;
}

// 阅读器里 bookDetail 的样子（字段是用户在阅读页 Console 里查到的）：title 是空串，书名要从 document.title 取。
const sampleDetail = (extra = {}) => ({
  title: '',
  bookAuthor: '【美】纳西姆·尼古拉斯·塔勒布',
  classifyName: '心理学',
  bookIntro: '一本讲不确定性的书。',
  authorInfo: '作者介绍',
  publishTime: '2011-01-01',
  ...extra,
});

const infoMessages = (env) => env.posted.filter((p) => p.data.source === 'dra-book-info');
const pageMessages = (env) => env.posted.filter((p) => p.data.source === 'dra-static-pages');

test('读到 bookDetail 时发出书籍信息：只含四个字段，targetOrigin 是页面自己的 origin', () => {
  const env = load({ [READER]: el(vmWithStore(0, { bookDetail: sampleDetail() })) });
  assert.equal(pageMessages(env).length, 0);
  const msgs = infoMessages(env);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].targetOrigin, ORIGIN);
  assert.equal(msgs[0].data.href, HREF);
  assert.deepEqual(plain(msgs[0].data.info), {
    title: '',
    author: '【美】纳西姆·尼古拉斯·塔勒布',
    category: '心理学',
    intro: '一本讲不确定性的书。',
  });
});

test('书籍信息的字段去掉首尾空白，书名取 bookDetail.title', () => {
  const detail = sampleDetail({ title: '  黑天鹅  ', bookAuthor: ' 塔勒布\n', classifyName: '\t心理学', bookIntro: '  简介  ' });
  const env = load({ [READER]: el(vmWithStore(0, { bookDetail: detail })) });
  assert.deepEqual(plain(infoMessages(env)[0].data.info), { title: '黑天鹅', author: '塔勒布', category: '心理学', intro: '简介' });
});

test('简介只取前 500 个字符，按字符数截，不把代理对截成两半', () => {
  const long = load({ [READER]: el(vmWithStore(0, { bookDetail: sampleDetail({ bookIntro: 'a'.repeat(800) }) })) });
  assert.equal(infoMessages(long)[0].data.info.intro.length, 500);
  const exact = load({ [READER]: el(vmWithStore(0, { bookDetail: sampleDetail({ bookIntro: 'b'.repeat(500) }) })) });
  assert.equal(infoMessages(exact)[0].data.info.intro.length, 500);
  // 每个字符占两个 UTF-16 单元：取 500 个字符就是 1000 个单元，最后一个字符是完整的
  const emoji = load({ [READER]: el(vmWithStore(0, { bookDetail: sampleDetail({ bookIntro: '😀'.repeat(600) }) })) });
  const intro = infoMessages(emoji)[0].data.info.intro;
  assert.equal(Array.from(intro).length, 500);
  assert.equal(intro, '😀'.repeat(500));
});

test('不是字符串的字段当空串；四项都是空串（或空白）时不发', () => {
  const mixed = load({
    [READER]: el(vmWithStore(0, { bookDetail: { title: 123, bookAuthor: '作者', classifyName: null, bookIntro: { a: 1 } } })),
  });
  assert.deepEqual(plain(infoMessages(mixed)[0].data.info), { title: '', author: '作者', category: '', intro: '' });
  const empties = [
    {},
    { title: '', bookAuthor: '', classifyName: '', bookIntro: '' },
    { title: '  ', bookAuthor: '\n', classifyName: '\t', bookIntro: ' ' },
    { title: 1, bookAuthor: true, classifyName: null, bookIntro: [] },
    { authorInfo: '只有作者介绍', publishTime: '2011' }, // 别的字段不取
  ];
  for (const detail of empties) {
    const env = load({ [READER]: el(vmWithStore(0, { bookDetail: detail })) });
    env.tick();
    env.request();
    assert.equal(infoMessages(env).length, 0, JSON.stringify(detail));
  }
});

test('只有页码表没有 bookDetail 时只发页码表；只有 bookDetail 没有页码表时只发书籍信息；两样都有时各发一条', () => {
  const onlyPages = load({ [READER]: el(vmWithStore(0, { staticPages: sampleTable() })) });
  assert.equal(pageMessages(onlyPages).length, 1);
  assert.equal(infoMessages(onlyPages).length, 0);
  const onlyInfo = load({ [READER]: el(vmWithStore(0, { bookDetail: sampleDetail() })) });
  assert.equal(pageMessages(onlyInfo).length, 0);
  assert.equal(infoMessages(onlyInfo).length, 1);
  const both = load({ [READER]: el(vmWithStore(0, { staticPages: sampleTable(), bookDetail: sampleDetail() })) });
  assert.equal(pageMessages(both).length, 1);
  assert.equal(infoMessages(both).length, 1);
  assert.deepEqual(plain(pageMessages(both)[0].data.pages), sampleTable());
});

test('bookDetail 的查找方式和页码表一样：沿 $parent 最多 10 层，第一个锚点读不到时用第二个，不是对象的跳过', () => {
  assert.equal(infoMessages(load({ [READER]: el(vmWithStore(9, { bookDetail: sampleDetail() })) })).length, 1);
  assert.equal(infoMessages(load({ [READER]: el(vmWithStore(10, { bookDetail: sampleDetail() })) })).length, 0);
  assert.equal(infoMessages(load({ [FOOTER]: el(vmWithStore(1, { bookDetail: sampleDetail() })) })).length, 1);
  const fallback = load({ [READER]: el(vmWithStore(0, { bookDetail: 'not-an-object' })), [FOOTER]: el(vmWithStore(0, { bookDetail: sampleDetail() })) });
  assert.equal(infoMessages(fallback).length, 1);
  // 里层的 store 没有 bookDetail，外层有：取外层的
  const outer = el({ store: {}, $parent: { store: { bookDetail: sampleDetail() } } });
  assert.equal(infoMessages(load({ [READER]: outer })).length, 1);
  for (const bad of [null, undefined, 'x', 5]) {
    assert.equal(infoMessages(load({ [READER]: el(vmWithStore(0, { bookDetail: bad })) })).length, 0);
  }
});

test('书籍信息的签名不变时不重发，地址、书名、作者、分类、简介长度变了才重发，收到请求时不看签名', () => {
  const elements = { [READER]: el(vmWithStore(0, { bookDetail: sampleDetail({ title: '黑天鹅' }) })) };
  const env = load(elements);
  assert.equal(infoMessages(env).length, 1);
  env.tick();
  env.tick();
  assert.equal(infoMessages(env).length, 1);
  // 内容没变但换了个新对象，签名一样，不重发
  elements[READER] = el(vmWithStore(0, { bookDetail: sampleDetail({ title: '黑天鹅' }) }));
  env.tick();
  assert.equal(infoMessages(env).length, 1);
  // 收到请求：不看签名，重发
  env.request();
  assert.equal(infoMessages(env).length, 2);
  assert.deepEqual(plain(infoMessages(env)[1].data), plain(infoMessages(env)[0].data));
  // 各个字段变了
  const variants = [
    sampleDetail({ title: '反脆弱' }),
    sampleDetail({ title: '反脆弱', bookAuthor: '别人' }),
    sampleDetail({ title: '反脆弱', bookAuthor: '别人', classifyName: '投资' }),
    sampleDetail({ title: '反脆弱', bookAuthor: '别人', classifyName: '投资', bookIntro: '简介长了很多很多' }),
  ];
  let count = 2;
  for (const detail of variants) {
    elements[READER] = el(vmWithStore(0, { bookDetail: detail }));
    env.tick();
    count += 1;
    assert.equal(infoMessages(env).length, count);
  }
  // 地址变了
  env.location.href = `${ORIGIN}/ebook/reader?id=other`;
  env.tick();
  assert.equal(infoMessages(env).length, count + 1);
  assert.equal(infoMessages(env)[count].data.href, `${ORIGIN}/ebook/reader?id=other`);
});

test('书籍信息后来才出现：先找不到，出现后下一次检查就发', () => {
  const elements = {};
  const env = load(elements);
  env.tick();
  assert.equal(infoMessages(env).length, 0);
  elements[READER] = el(vmWithStore(0, { bookDetail: sampleDetail() }));
  env.tick();
  assert.equal(infoMessages(env).length, 1);
});

test('读 bookDetail 时抛异常（getter 抛错）不发，也不影响页码表照常发', () => {
  const store = { staticPages: sampleTable() };
  Object.defineProperty(store, 'bookDetail', {
    get() {
      throw new Error('boom');
    },
  });
  let env;
  assert.doesNotThrow(() => {
    env = load({ [READER]: el({ store }) });
  });
  assert.doesNotThrow(() => env.tick());
  assert.doesNotThrow(() => env.request());
  assert.equal(infoMessages(env).length, 0);
  // bookDetail 里某个字段的 getter 抛错：这次不发
  const detail = sampleDetail();
  Object.defineProperty(detail, 'bookIntro', {
    get() {
      throw new Error('boom');
    },
  });
  const env2 = load({ [READER]: el(vmWithStore(0, { staticPages: sampleTable(), bookDetail: detail })) });
  assert.doesNotThrow(() => env2.tick());
  assert.equal(infoMessages(env2).length, 0);
  assert.equal(pageMessages(env2).length, 1);
});

// ---------- content.js 转发书籍信息 ----------

// content.js 是 classic script，同样用 node:vm 在假的页面环境里执行：默认没有页块，不画高亮，只看消息转发和快照。
// blocks 是假的页块（见 fakeBlock），初始化时 content.js 会扫描一次，把提取出的页数据发给侧边栏。
function loadContent(key = 'abc', { blocks = [] } = {}) {
  const sent = [];
  const windowListeners = [];
  const runtimeListeners = [];
  const location = { href: `${ORIGIN}/ebook/reader?id=${key}`, origin: ORIGIN, search: `?id=${key}`, pathname: '/ebook/reader' };
  const window = {
    addEventListener(type, fn) {
      windowListeners.push({ type, fn });
    },
    postMessage() {},
  };
  const sandbox = {
    window,
    location,
    console: { warn() {}, error() {} },
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout() {},
    getComputedStyle: () => ({ backgroundColor: '' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'test',
        sendMessage(message) {
          sent.push(message);
          return Promise.resolve();
        },
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
      },
      storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
    },
    document: {
      title: '黑天鹅 - 得到APP',
      body: {},
      documentElement: { clientWidth: 1000, clientHeight: 800 },
      querySelectorAll: (selector) => (selector === 'div.book-chapter-wrapper > div[id]' ? blocks : []),
    },
  };
  runInNewContext(read('content.js'), sandbox, { filename: 'content.js' });
  const post = (data, event = {}) => {
    const e = { source: window, origin: ORIGIN, data, ...event };
    windowListeners.filter((l) => l.type === 'message').forEach((l) => l.fn(e));
  };
  const snapshot = () => {
    let reply;
    runtimeListeners.forEach((fn) => fn({ type: MSG.SNAPSHOT }, {}, (r) => (reply = r)));
    return plain(reply);
  };
  return { sent, location, post, snapshot, ofType: (type) => sent.filter((m) => m.type === type) };
}

const infoData = (info) => ({ source: 'dra-book-info', href: HREF, info });
const fullInfo = () => ({ title: '黑天鹅', author: '塔勒布', category: '心理学', intro: '简介' });

test('content.js 把书籍信息转给侧边栏：带上书，字段整理成四个字符串', () => {
  const env = loadContent();
  env.post(infoData(fullInfo()));
  const msgs = env.ofType(MSG.BOOK_INFO);
  assert.equal(msgs.length, 1);
  assert.deepEqual(plain(msgs[0].book), { key: 'abc', title: '黑天鹅 - 得到APP', url: `${ORIGIN}/ebook/reader?id=abc` });
  assert.deepEqual(plain(msgs[0].info), fullInfo());
  // 多余的字段丢掉，不是字符串的当空串，字符串去掉首尾空白
  const env2 = loadContent();
  env2.post(infoData({ title: ' 书 ', author: 5, category: null, intro: { a: 1 }, authorInfo: '作者介绍', secret: 'x' }));
  assert.deepEqual(plain(env2.ofType(MSG.BOOK_INFO)[0].info), { title: '书', author: '', category: '', intro: '' });
});

test('content.js 按上限截断书籍信息的各个字段', () => {
  const env = loadContent();
  env.post(infoData({ title: 't'.repeat(300), author: 'a'.repeat(300), category: 'c'.repeat(300), intro: 'i'.repeat(900) }));
  const info = env.ofType(MSG.BOOK_INFO)[0].info;
  assert.deepEqual(
    { title: info.title.length, author: info.author.length, category: info.category.length, intro: info.intro.length },
    BOOK_INFO_LIMITS,
  );
});

test('content.js 和上一份相同的书籍信息不重发，内容变了或者换了书才发', () => {
  const env = loadContent('abc');
  env.post(infoData(fullInfo()));
  env.post(infoData(fullInfo()));
  assert.equal(env.ofType(MSG.BOOK_INFO).length, 1);
  env.post(infoData({ ...fullInfo(), category: '投资' }));
  assert.equal(env.ofType(MSG.BOOK_INFO).length, 2);
  // 换了一本书（地址里的 id 变了），同样的内容也要发
  env.location.search = '?id=other';
  env.post(infoData({ ...fullInfo(), category: '投资' }));
  assert.equal(env.ofType(MSG.BOOK_INFO).length, 3);
  assert.equal(env.ofType(MSG.BOOK_INFO)[2].book.key, 'other');
});

test('content.js 丢掉不合法的书籍信息消息，也不理来源不对的消息', () => {
  const env = loadContent();
  for (const info of [undefined, null, 'x', 5, [], ['a'], {}, { title: '', author: ' ', category: 1, intro: null }]) env.post(infoData(info));
  env.post({ source: 'dra-book-info' });
  env.post(null);
  env.post('dra-book-info');
  env.post(infoData(fullInfo()), { source: {} });
  env.post(infoData(fullInfo()), { source: null });
  env.post(infoData(fullInfo()), { origin: 'https://evil.example' });
  env.post({ source: 'something-else', info: fullInfo() });
  assert.equal(env.ofType(MSG.BOOK_INFO).length, 0);
});

test('content.js 的快照里带书籍信息：没收到过是 null，收到后是整理过的，换了书又是 null；页码表照常转发', () => {
  const env = loadContent('abc');
  assert.equal(env.snapshot().bookInfo, null);
  env.post(infoData({ ...fullInfo(), authorInfo: 'x' }));
  assert.deepEqual(env.snapshot().bookInfo, fullInfo());
  assert.equal(env.snapshot().staticPages, null);
  env.post({ source: 'dra-static-pages', href: HREF, pages: sampleTable() });
  assert.equal(env.ofType(MSG.STATIC_PAGES).length, 1);
  assert.equal(env.snapshot().staticPages.length, 3);
  assert.deepEqual(env.snapshot().bookInfo, fullInfo());
  env.location.search = '?id=other';
  assert.equal(env.snapshot().bookInfo, null);
  assert.equal(env.snapshot().staticPages, null);
});

// ---------- content.js 提取页数据 ----------

// 假的页块：阅读器的 div（id 是页 id）> svg（height 是页高）> text[offset]（每个字一个）。
// 只实现 content.js 读到的方法。glyphs 是 [offset, 字]，字都在同一行。height 为 null 时 svg 不带 height。
function fakeBlock(id, height, glyphs) {
  const attrs = (o) => ({
    getAttribute: (name) => (Object.hasOwn(o, name) ? String(o[name]) : null),
    hasAttribute: (name) => Object.hasOwn(o, name),
  });
  const texts = glyphs.map(([offset, c], i) => ({
    ...attrs({ offset, len: 3, x: 40 + i * 20, y: 100, width: 20, height: 22, style: 'font-size: 20px' }),
    textContent: c,
  }));
  const svg = {
    ...attrs(height == null ? {} : { height }),
    querySelectorAll: (selector) => (selector === 'text[offset]' ? texts : []),
    querySelector: () => null,
  };
  return {
    id,
    querySelector: (selector) => (selector === 'svg' ? svg : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
}

test('content.js 的页序号：页 id 最后那个数是页顶像素，章节第一页的序号是 0', () => {
  // 页 id 的格式照阅读器的实际样子：章节第一页是 <章节>-<起始偏移>-0，第二页的最后那个数是页高
  const env = loadContent('abc', {
    blocks: [
      fakeBlock('chapter08.xhtml-356-0', 1281, [[356, '甲']]),
      fakeBlock('chapter08.xhtml-2851-1281', 1281, [[2851, '乙']]),
      fakeBlock('chapter08.xhtml-5728-2562', 1281, [[5728, '丙']]),
      fakeBlock('chapter08.xhtml-8902-3843', null, [[8902, '丁']]), // 读不到页高：序号为 null
    ],
  });
  const pages = env.ofType(MSG.PAGES).flatMap((m) => plain(m.pages));
  assert.deepEqual(
    pages.map((p) => [p.pageId, p.chapterId, p.beginOffset, p.pxTop, p.pageHeight, p.pageIndex]),
    [
      ['chapter08.xhtml-356-0', 'chapter08.xhtml', 356, 0, 1281, 0],
      ['chapter08.xhtml-2851-1281', 'chapter08.xhtml', 2851, 1281, 1281, 1],
      ['chapter08.xhtml-5728-2562', 'chapter08.xhtml', 5728, 2562, 1281, 2],
      ['chapter08.xhtml-8902-3843', 'chapter08.xhtml', 8902, 3843, 0, null],
    ],
  );
  assert.deepEqual(pages[1].glyphs.map((g) => [g.o, g.l, g.c, g.fs]), [[2851, 3, '乙', 20]]);
});

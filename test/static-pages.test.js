import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { MSG } from '../src/lib/config.js';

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

test('消息名、消息类型和项数上限，在 static-pages.js、content.js、config.js、points.js 里是一致的', () => {
  const content = read('content.js');
  const grab = (text, name) => {
    const m = new RegExp(`const ${name} = '([^']+)'`).exec(text);
    return m ? m[1] : null;
  };
  assert.equal(grab(source, 'SOURCE'), 'dra-static-pages');
  assert.equal(grab(source, 'REQUEST_SOURCE'), 'dra-static-pages-request');
  assert.equal(grab(content, 'STATIC_PAGES_SOURCE'), grab(source, 'SOURCE'));
  assert.equal(grab(content, 'STATIC_PAGES_REQUEST'), grab(source, 'REQUEST_SOURCE'));
  // content.js 里 MSG 的副本
  const copy = /MSG = \{[^}]*STATIC_PAGES: '([^']+)'/.exec(content);
  assert.ok(copy, 'content.js 的 MSG 里有 STATIC_PAGES');
  assert.equal(copy[1], MSG.STATIC_PAGES);
  // 项数上限
  const points = readFileSync(new URL('../src/lib/points.js', import.meta.url), 'utf8');
  const max = (text, name) => Number((new RegExp(`const ${name} = (\\d+)`).exec(text) || [])[1]);
  assert.equal(max(content, 'STATIC_PAGES_MAX'), 20000);
  assert.equal(max(points, 'STATIC_PAGES_MAX'), max(content, 'STATIC_PAGES_MAX'));
});

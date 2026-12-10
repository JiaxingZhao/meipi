import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ATTENTION_MSG,
  ATTENTION_QUERY,
  WINDOW_ID_NONE,
  attentionMessage,
  focusedWindowIdOf,
} from '../src/lib/attention.js';

// ---------- 纯函数 ----------

test('焦点窗口就是阅读页所在的窗口时，focused 为 true', () => {
  const m = attentionMessage({ tabWindowId: 7, focusedWindowId: 7, idleState: 'active' });
  assert.deepEqual(m, { type: 'dra:attention', focused: true, locked: false });
});

test('焦点在别的窗口、或者没有窗口有焦点（WINDOW_ID_NONE）时，focused 为 false', () => {
  assert.equal(attentionMessage({ tabWindowId: 7, focusedWindowId: 8, idleState: 'active' }).focused, false);
  assert.equal(attentionMessage({ tabWindowId: 7, focusedWindowId: WINDOW_ID_NONE, idleState: 'active' }).focused, false);
  assert.equal(WINDOW_ID_NONE, -1);
});

test('阅读页所在窗口未知（没有 windowId）时，focused 为 false，哪怕焦点窗口也是未知值', () => {
  assert.equal(attentionMessage({ focusedWindowId: 7, idleState: 'active' }).focused, false);
  assert.equal(attentionMessage({ tabWindowId: undefined, focusedWindowId: undefined, idleState: 'active' }).focused, false);
  assert.equal(attentionMessage({ tabWindowId: WINDOW_ID_NONE, focusedWindowId: WINDOW_ID_NONE, idleState: 'active' }).focused, false);
});

test('idle 状态为 locked 时 locked 为 true；idle、active 和其他值时为 false', () => {
  const locked = (idleState) => attentionMessage({ tabWindowId: 1, focusedWindowId: 1, idleState }).locked;
  assert.equal(locked('locked'), true);
  assert.equal(locked('idle'), false); // 一段时间没有操作不算暂停
  assert.equal(locked('active'), false);
  assert.equal(locked(undefined), false);
  assert.equal(locked('LOCKED'), false);
});

test('focusedWindowIdOf：窗口真的有焦点时给它的 id，否则是 WINDOW_ID_NONE', () => {
  assert.equal(focusedWindowIdOf({ id: 3, focused: true }), 3);
  assert.equal(focusedWindowIdOf({ id: 3, focused: false }), WINDOW_ID_NONE);
  assert.equal(focusedWindowIdOf(undefined), WINDOW_ID_NONE);
  assert.equal(focusedWindowIdOf({ focused: true }), WINDOW_ID_NONE);
});

test('阅读页（pace.js）里的消息类型字符串副本与这里一致', () => {
  const source = readFileSync(new URL('../src/content/pace.js', import.meta.url), 'utf8');
  const grab = (name) => {
    const m = new RegExp(`const ${name} = '([^']+)'`).exec(source);
    return m ? m[1] : null;
  };
  assert.equal(grab('ATTENTION_MSG'), ATTENTION_MSG);
  assert.equal(grab('ATTENTION_QUERY'), ATTENTION_QUERY);
});

// ---------- background.js：用假的 chrome 对象驱动 ----------

// 假的 chrome：记录 background.js 注册的监听，查询结果和标签页由 env 控制。
const listeners = { focus: [], idle: [], message: [] };
const env = {};
function resetEnv() {
  Object.assign(env, {
    tabs: [],
    lastFocused: { id: 1, focused: true },
    idleState: 'active',
    failIdle: false,
    failWindows: false,
    rejectSend: false,
    sent: [],
    queries: [],
  });
}
resetEnv();

const event = () => ({ addListener() {} });
globalThis.chrome = {
  runtime: {
    id: 'ext-id',
    lastError: undefined,
    onInstalled: event(),
    onStartup: event(),
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
  },
  sidePanel: { setPanelBehavior: () => Promise.resolve() },
  windows: {
    onFocusChanged: { addListener: (fn) => listeners.focus.push(fn) },
    getLastFocused: () => (env.failWindows ? Promise.reject(new Error('no window')) : Promise.resolve(env.lastFocused)),
  },
  idle: {
    onStateChanged: { addListener: (fn) => listeners.idle.push(fn) },
    queryState(seconds, cb) {
      if (env.failIdle) {
        chrome.runtime.lastError = { message: 'idle failed' };
        cb(undefined);
        chrome.runtime.lastError = undefined;
      } else {
        cb(env.idleState);
      }
    },
  },
  tabs: {
    async query(q) {
      env.queries.push(q);
      return env.tabs;
    },
    sendMessage(id, msg) {
      env.sent.push({ id, msg });
      return env.rejectSend ? Promise.reject(new Error('Receiving end does not exist')) : Promise.resolve();
    },
  },
};

// 监听必须在模块加载时同步注册（service worker 的要求）：import 一返回，就应该已经注册好了。
await import('../src/background.js');

// 等所有排队的 Promise 都跑完
const flush = () => new Promise((resolve) => setImmediate(resolve));
const sentBy = (id) => env.sent.filter((s) => s.id === id).map((s) => s.msg);

test('background.js：焦点、锁屏、消息三个监听都在加载时同步注册', () => {
  assert.equal(listeners.focus.length, 1);
  assert.equal(listeners.idle.length, 1);
  assert.equal(listeners.message.length, 1);
});

test('焦点窗口变化：每个阅读页收到自己的状态，锁屏状态用 queryState 补上', async () => {
  resetEnv();
  env.tabs = [
    { id: 10, windowId: 1 },
    { id: 11, windowId: 2 },
  ];
  env.idleState = 'locked';
  listeners.focus[0](2);
  await flush();
  assert.deepEqual(env.queries, [{ url: 'https://*.dedao.cn/*' }]);
  assert.deepEqual(sentBy(10), [{ type: 'dra:attention', focused: false, locked: true }]);
  assert.deepEqual(sentBy(11), [{ type: 'dra:attention', focused: true, locked: true }]);
});

test('切到别的应用（WINDOW_ID_NONE）：所有阅读页都 focused 为 false', async () => {
  resetEnv();
  env.tabs = [
    { id: 10, windowId: 1 },
    { id: 11, windowId: 2 },
  ];
  listeners.focus[0](WINDOW_ID_NONE);
  await flush();
  assert.deepEqual(
    env.sent.map((s) => s.msg.focused),
    [false, false],
  );
});

test('锁屏状态变化：焦点窗口用 getLastFocused 补上；locked 只认 locked', async () => {
  resetEnv();
  env.tabs = [
    { id: 10, windowId: 1 },
    { id: 11, windowId: 2 },
  ];
  listeners.idle[0]('locked');
  await flush();
  assert.deepEqual(sentBy(10), [{ type: 'dra:attention', focused: true, locked: true }]);
  assert.deepEqual(sentBy(11), [{ type: 'dra:attention', focused: false, locked: true }]);

  resetEnv();
  env.tabs = [{ id: 10, windowId: 1 }];
  listeners.idle[0]('idle'); // 一段时间没有操作，不算暂停
  await flush();
  assert.deepEqual(sentBy(10), [{ type: 'dra:attention', focused: true, locked: false }]);

  resetEnv();
  env.tabs = [{ id: 10, windowId: 1 }];
  env.lastFocused = { id: 1, focused: false }; // 最后聚焦的窗口现在没有焦点：在别的应用里
  listeners.idle[0]('active');
  await flush();
  assert.deepEqual(sentBy(10), [{ type: 'dra:attention', focused: false, locked: false }]);
});

test('有的标签页没有内容脚本、发消息报错：忽略，其他标签页照常收到', async () => {
  resetEnv();
  env.tabs = [
    { id: 10, windowId: 1 },
    { id: 11, windowId: 1 },
  ];
  env.rejectSend = true;
  listeners.focus[0](1);
  await flush();
  assert.equal(env.sent.length, 2);
});

test('另一半状态查不到时不发消息，也不影响下一次事件', async () => {
  const warn = console.warn;
  console.warn = () => {}; // 失败时 background.js 会打一行警告，测试里不需要
  try {
    resetEnv();
    env.tabs = [{ id: 10, windowId: 1 }];
    env.failIdle = true;
    listeners.focus[0](1);
    await flush();
    assert.equal(env.sent.length, 0);

    env.failIdle = false;
    env.failWindows = true;
    listeners.idle[0]('locked');
    await flush();
    assert.equal(env.sent.length, 0);

    env.failWindows = false;
    listeners.focus[0](1);
    await flush();
    assert.equal(env.sent.length, 1);
  } finally {
    console.warn = warn;
  }
});

test('事件按发生顺序处理：先到的先发', async () => {
  resetEnv();
  env.tabs = [{ id: 10, windowId: 1 }];
  listeners.focus[0](WINDOW_ID_NONE);
  listeners.idle[0]('locked');
  listeners.focus[0](1);
  await flush();
  assert.deepEqual(
    env.sent.map((s) => [s.msg.focused, s.msg.locked]),
    [
      [false, false],
      [true, true],
      [true, false], // 补上的锁屏状态来自 queryState，这里的假环境始终是 active
    ],
  );
});

function ask(msg, sender) {
  const replies = [];
  const ret = listeners.message[0](msg, sender, (r) => replies.push(r));
  return { ret, replies };
}

test('阅读页询问当前状态：按发送者所在的窗口回复', async () => {
  resetEnv();
  env.lastFocused = { id: 2, focused: true };
  env.idleState = 'active';
  const a = ask({ type: ATTENTION_QUERY }, { id: 'ext-id', tab: { id: 10, windowId: 2 } });
  assert.equal(a.ret, true); // 异步回复，必须返回 true
  await flush();
  assert.deepEqual(a.replies, [{ type: 'dra:attention', focused: true, locked: false }]);

  const b = ask({ type: ATTENTION_QUERY }, { id: 'ext-id', tab: { id: 11, windowId: 1 } });
  await flush();
  assert.deepEqual(b.replies, [{ type: 'dra:attention', focused: false, locked: false }]);
});

test('询问时查不到状态：回复 null，通道不挂着', async () => {
  resetEnv();
  env.failIdle = true;
  const a = ask({ type: ATTENTION_QUERY }, { id: 'ext-id', tab: { id: 10, windowId: 1 } });
  assert.equal(a.ret, true);
  await flush();
  assert.deepEqual(a.replies, [null]);

  resetEnv();
  env.failWindows = true;
  const b = ask({ type: ATTENTION_QUERY }, { id: 'ext-id', tab: { id: 10, windowId: 1 } });
  await flush();
  assert.deepEqual(b.replies, [null]);
});

test('其他消息和来源不对的询问：不处理、不回复、返回 false', async () => {
  resetEnv();
  const cases = [
    [{ type: 'dra:pages' }, { id: 'ext-id', tab: { id: 10, windowId: 1 } }],
    [{ type: 'dra:position' }, { id: 'ext-id', tab: { id: 10, windowId: 1 } }],
    [null, { id: 'ext-id', tab: { id: 10, windowId: 1 } }],
    [{ type: ATTENTION_QUERY }, { id: 'other-ext', tab: { id: 10, windowId: 1 } }],
    [{ type: ATTENTION_QUERY }, { id: 'ext-id' }], // 不是来自标签页（比如侧边栏）
    [{ type: ATTENTION_QUERY }, undefined],
  ];
  for (const [msg, sender] of cases) {
    const r = ask(msg, sender);
    assert.equal(r.ret, false);
    await flush();
    assert.deepEqual(r.replies, []);
  }
});

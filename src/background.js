// 后台脚本做两件事：
// 1. 点击插件图标时打开侧边栏。
// 2. 把窗口焦点和锁屏状态告诉得到阅读页，让阅读页只在用户真的在看时计阅读速度。
//    chrome.windows 和 chrome.idle 的事件只有后台脚本能收到，所以由这里监听、再发消息给阅读页。
// 分析、调用 API 都放在侧边栏页面里，不放在这里，
// 因为 service worker 在长时间等待 fetch 时会被回收。
//
// service worker 随时可能被回收再唤醒，所以事件监听都在顶层同步注册，状态不放在内存里，每次需要时现查。

import { ATTENTION_QUERY, attentionMessage, focusedWindowIdOf } from './lib/attention.js';

const DEDAO_URL = 'https://*.dedao.cn/*'; // 与 manifest 里内容脚本的匹配范围一致
const IDLE_QUERY_SECONDS = 60; // queryState 必须给一个秒数；这里只用 locked，idle 不算暂停，所以取值不影响结果

function enableOpenOnActionClick() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('[dra] setPanelBehavior 失败', err));
}

chrome.runtime.onInstalled.addListener(enableOpenOnActionClick);
chrome.runtime.onStartup.addListener(enableOpenOnActionClick);

// ---------- 阅读页的计时状态 ----------

// 当前的焦点窗口 id；没有 Chrome 窗口有焦点（切到别的应用）时是 WINDOW_ID_NONE。
async function queryFocusedWindowId() {
  return focusedWindowIdOf(await chrome.windows.getLastFocused());
}

// 用回调形式再包成 Promise：idle.queryState 的 Promise 写法各个 Chrome 版本支持得不一致，回调形式都可以。
function queryIdleState() {
  return new Promise((resolve, reject) => {
    chrome.idle.queryState(IDLE_QUERY_SECONDS, (state) => {
      const err = chrome.runtime.lastError;
      if (err) reject(err);
      else resolve(state);
    });
  });
}

// 通知所有得到阅读页。known 里是刚发生的事件已经给出的那一半状态，另一半现查：
//   焦点变化：known = { focusedWindowId }，用 queryState 补上锁屏状态；
//   锁屏状态变化：known = { idleState }，用 getLastFocused 补上焦点窗口。
// 每个标签页收到的是它自己的状态：focused 取决于它所在的窗口是不是焦点窗口。
// 另一半查不到时不发：宁可这次不通知，也不发一个猜出来的状态。
async function broadcastAttention(known) {
  const focusedWindowId = known.focusedWindowId !== undefined ? known.focusedWindowId : await queryFocusedWindowId();
  const idleState = known.idleState !== undefined ? known.idleState : await queryIdleState();
  const tabs = await chrome.tabs.query({ url: DEDAO_URL });
  for (const tab of tabs) {
    const msg = attentionMessage({ tabWindowId: tab.windowId, focusedWindowId, idleState });
    // 没有内容脚本的标签页（比如插件装好之前打开的页面），或者内容脚本不回复，都会报错，忽略
    try {
      chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
    } catch (e) {
      // 同步抛出的情况同样忽略
    }
  }
}

// 事件按到达顺序串行处理：每次处理都要等查询，并发的话，先发生的事件可能后发出消息，让阅读页收到过期的状态。
let queue = Promise.resolve();
function enqueueBroadcast(known) {
  queue = queue.then(() => broadcastAttention(known)).catch((err) => console.warn('[dra] 通知阅读页计时状态失败', err));
}

chrome.windows.onFocusChanged.addListener((windowId) => enqueueBroadcast({ focusedWindowId: windowId }));
chrome.idle.onStateChanged.addListener((state) => enqueueBroadcast({ idleState: state }));

// 阅读页刚加载时问一次当前状态。只回应阅读页（内容脚本）发来的询问；其他消息一律不处理、不回复，
// 内容脚本发给侧边栏的位置和页数据也会经过这里，不能影响它们。
// 要异步回复就必须返回 true，并且无论成功失败都要调用 sendResponse，否则消息通道一直挂着。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== ATTENTION_QUERY) return false;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return false;
  const tabWindowId = sender.tab.windowId;
  Promise.all([queryFocusedWindowId(), queryIdleState()])
    .then(([focusedWindowId, idleState]) => sendResponse(attentionMessage({ tabWindowId, focusedWindowId, idleState })))
    .catch(() => sendResponse(null)); // 问不到时回 null，阅读页保持默认状态
  return true;
});

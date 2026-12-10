// 阅读页"用户有没有在看"的状态：后台脚本把窗口焦点和锁屏状态告诉阅读页。
// 阅读页据此计速度：锁屏时暂停，窗口失去焦点时不暂停，只把这段时间单独累计、每屏封顶（见 src/content/pace.js）。
// 本文件只有纯函数，不碰 chrome，background.js import 它，node 测试也直接 import。
//
// 阅读页（classic script，不能 import）里有这两个消息类型字符串的副本，改动这里时必须同步修改
// src/content/pace.js 里的 ATTENTION_MSG 和 ATTENTION_QUERY；test/attention.test.js 会对照检查。

// 后台推给阅读页的消息：{ type, focused, locked }。
export const ATTENTION_MSG = 'dra:attention';
// 阅读页刚加载时问后台要一次当前状态，后台用 { type: ATTENTION_MSG, focused, locked } 回复。
export const ATTENTION_QUERY = 'dra:attention?';

// chrome.windows.WINDOW_ID_NONE 的值：切到别的应用时，没有任何 Chrome 窗口有焦点。
export const WINDOW_ID_NONE = -1;

// chrome.idle 的状态里只有 locked 算暂停。idle（一段时间没有键鼠操作）不算：读一屏几分钟不碰键盘鼠标很正常。
export const IDLE_LOCKED = 'locked';

// getLastFocused 返回的窗口：真的有焦点时给出它的 id，否则（切到别的应用）给 WINDOW_ID_NONE。
export function focusedWindowIdOf(win) {
  return win && win.focused && Number.isFinite(win.id) ? win.id : WINDOW_ID_NONE;
}

// 给定阅读页所在窗口的 id、当前焦点窗口的 id 和 idle 状态，算出要发给这个阅读页的消息。
// focused 看的是阅读页所在的窗口是不是焦点窗口，不是页面本身有没有焦点：
// 点侧边栏、点地址栏时页面失去焦点，但用户仍在读书，所在窗口还是焦点窗口，不算失去焦点。
// 阅读页所在窗口未知（没有 windowId）时按没有焦点处理。
export function attentionMessage({ tabWindowId, focusedWindowId, idleState }) {
  const known = Number.isFinite(tabWindowId) && tabWindowId !== WINDOW_ID_NONE;
  return {
    type: ATTENTION_MSG,
    focused: known && tabWindowId === focusedWindowId,
    locked: idleState === IDLE_LOCKED,
  };
}

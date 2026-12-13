// 侧边栏跟哪个标签页。每个 Chrome 窗口的侧边栏是各自独立的页面，只跟着自己所在窗口的当前标签页走。
// v0.24 以前按"最后用过的窗口"找当前标签页，而切换标签页的事件对所有窗口都会触发：
// 在别的窗口里切标签页，这个窗口的侧边栏也跟着绑到别的窗口的页面上；回到原窗口不会触发任何事件，
// 刷新阅读页时，页面加载完成的事件和内容脚本发来的消息又因为不是已绑定的标签页被丢掉，只能关掉侧边栏再打开。
//
// ownWindowId 是侧边栏所在窗口的 id，侧边栏打开时用 chrome.windows.getCurrent 取一次、之后不再变；
// 拿不到时是 null，这时找标签页退回 currentWindow（扩展页面里指代码所在的窗口），切换标签页的事件不按窗口过滤，
// 另外两种兜底（下面的 isPanelActiveTab 用到的）不生效。
// 纯函数，窗口 id 和标签页由调用方传进来，可以在 node 里单测。

const knownWindow = (id) => Number.isInteger(id);

// chrome.tabs.query 的条件：侧边栏所在窗口里的当前标签页。
export function activeTabQuery(ownWindowId) {
  return knownWindow(ownWindowId) ? { active: true, windowId: ownWindowId } : { active: true, currentWindow: true };
}

// 切换标签页的事件（tabs.onActivated 给的 windowId）是不是发生在侧边栏所在的窗口。不知道自己的窗口时都算。
export function inPanelWindow(windowId, ownWindowId) {
  return !knownWindow(ownWindowId) || windowId === ownWindowId;
}

// tab 是不是侧边栏所在窗口里的当前标签页。不知道自己的窗口时一律不算，免得别的窗口的页面把侧边栏拉过去。
export function isPanelActiveTab(tab, ownWindowId) {
  return Boolean(knownWindow(ownWindowId) && tab && tab.active === true && tab.windowId === ownWindowId);
}

// 标签页更新事件（tabs.onUpdated）要不要重新找标签页：页面加载完成或网址变了，
// 并且是已绑定的标签页，或者是本窗口的当前标签页（正常不会出现没绑上的情况，作为兜底）。
export function shouldRefreshOnUpdate({ tabId, info, tab, boundTabId, ownWindowId }) {
  if (!info || !(info.status === 'complete' || info.url)) return false;
  return tabId === boundTabId || isPanelActiveTab(tab, ownWindowId);
}

// 内容脚本发来的消息不是已绑定的标签页发的，但发消息的是本窗口的当前标签页：说明绑错了，要重新找。
export function shouldRebindOnMessage(senderTab, boundTabId, ownWindowId) {
  return Boolean(senderTab && senderTab.id !== boundTabId && isPanelActiveTab(senderTab, ownWindowId));
}

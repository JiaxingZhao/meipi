// 后台脚本只做一件事：点击插件图标时打开侧边栏。
// 分析、调用 API 都放在侧边栏页面里，不放在这里，
// 因为 service worker 在长时间等待 fetch 时会被回收。

function enableOpenOnActionClick() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('[dra] setPanelBehavior 失败', err));
}

chrome.runtime.onInstalled.addListener(enableOpenOnActionClick);
chrome.runtime.onStartup.addListener(enableOpenOnActionClick);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeTabQuery, inPanelWindow, isPanelActiveTab, shouldRefreshOnUpdate, shouldRebindOnMessage } from '../src/lib/panel-tab.js';

// 场景：侧边栏开在窗口 1，阅读页是窗口 1 里的标签页 11；用户在窗口 2 里浏览别的网站（标签页 21、22）。
const OWN = 1;
const reader = { id: 11, windowId: 1, active: true };
const otherActive = { id: 21, windowId: 2, active: true };
const ownBackground = { id: 12, windowId: 1, active: false };

test('activeTabQuery：知道自己的窗口时只找这个窗口；不知道时退回 currentWindow，不用 lastFocusedWindow', () => {
  assert.deepEqual(activeTabQuery(OWN), { active: true, windowId: 1 });
  for (const bad of [null, undefined, NaN, '1', 1.5]) {
    assert.deepEqual(activeTabQuery(bad), { active: true, currentWindow: true }, String(bad));
  }
});

test('inPanelWindow：别的窗口里切换标签页不理会；不知道自己的窗口时都理会', () => {
  assert.equal(inPanelWindow(1, OWN), true);
  assert.equal(inPanelWindow(2, OWN), false);
  assert.equal(inPanelWindow(2, null), true);
});

test('isPanelActiveTab：只有本窗口的当前标签页算；不知道自己的窗口时都不算', () => {
  assert.equal(isPanelActiveTab(reader, OWN), true);
  assert.equal(isPanelActiveTab(otherActive, OWN), false);
  assert.equal(isPanelActiveTab(ownBackground, OWN), false);
  assert.equal(isPanelActiveTab(reader, null), false);
  assert.equal(isPanelActiveTab(null, OWN), false);
  assert.equal(isPanelActiveTab({ id: 11, windowId: 1 }, OWN), false); // 没有 active 字段
});

test('shouldRefreshOnUpdate：已绑定的标签页加载完成或网址变了就重新找', () => {
  const base = { tabId: 11, tab: reader, boundTabId: 11, ownWindowId: OWN };
  assert.equal(shouldRefreshOnUpdate({ ...base, info: { status: 'complete' } }), true);
  assert.equal(shouldRefreshOnUpdate({ ...base, info: { url: 'https://www.dedao.cn/ebook/reader' } }), true);
  assert.equal(shouldRefreshOnUpdate({ ...base, info: { status: 'loading' } }), false);
  assert.equal(shouldRefreshOnUpdate({ ...base, info: { title: 'x' } }), false);
  assert.equal(shouldRefreshOnUpdate({ ...base, info: null }), false);
});

test('shouldRefreshOnUpdate：侧边栏绑在别的窗口的标签页上时，刷新本窗口的阅读页也能重新找（v0.23 的问题）', () => {
  const info = { status: 'complete' };
  // 绑错到窗口 2 的标签页 21，用户回到窗口 1 刷新阅读页 11
  assert.equal(shouldRefreshOnUpdate({ tabId: 11, info, tab: reader, boundTabId: 21, ownWindowId: OWN }), true);
  // 别的窗口里的页面加载完成，不理会
  assert.equal(shouldRefreshOnUpdate({ tabId: 22, info, tab: { id: 22, windowId: 2, active: true }, boundTabId: 11, ownWindowId: OWN }), false);
  // 本窗口的后台标签页加载完成，不理会
  assert.equal(shouldRefreshOnUpdate({ tabId: 12, info, tab: ownBackground, boundTabId: 11, ownWindowId: OWN }), false);
  // 不知道自己的窗口时，只认已绑定的标签页
  assert.equal(shouldRefreshOnUpdate({ tabId: 11, info, tab: reader, boundTabId: 21, ownWindowId: null }), false);
  // 事件没带 tab 时，只认已绑定的标签页
  assert.equal(shouldRefreshOnUpdate({ tabId: 11, info, tab: undefined, boundTabId: 11, ownWindowId: OWN }), true);
  assert.equal(shouldRefreshOnUpdate({ tabId: 11, info, tab: undefined, boundTabId: 21, ownWindowId: OWN }), false);
});

test('shouldRebindOnMessage：本窗口的当前标签页发来消息、侧边栏却没绑在它上面时重新找', () => {
  assert.equal(shouldRebindOnMessage(reader, 21, OWN), true);
  assert.equal(shouldRebindOnMessage(reader, null, OWN), true);
  assert.equal(shouldRebindOnMessage(reader, 11, OWN), false); // 已经绑着
  assert.equal(shouldRebindOnMessage(otherActive, 11, OWN), false); // 别的窗口的阅读页
  assert.equal(shouldRebindOnMessage(ownBackground, 11, OWN), false); // 本窗口的后台标签页
  assert.equal(shouldRebindOnMessage(reader, 21, null), false); // 不知道自己的窗口
  assert.equal(shouldRebindOnMessage(undefined, 21, OWN), false);
});

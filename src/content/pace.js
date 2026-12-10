// 内容脚本（classic script，整个文件包在 IIFE 里）。
// 职责：在阅读器左下角"当前阅读至37%"后面接一段阅读速度和剩余时间的文字，并把统计记录存进 chrome.storage.local；
// 同时负责同一行右侧的划线图例（图例的几何和 DOM 在 legend.js 的 DraLegend，什么时候显示、什么时候重新定位由这里决定）。
// 当前位置由 content.js 调用 globalThis.DraPaceSink.onPosition(bookKey, visiblePageIds) 提供
// （可见页和书 key 的判定只有 content.js 那一份，这里不再自己算）；计算在 pace-core.js 的 DraPace 里。
// 本文件只管 DOM 和存储，不调用任何接口，不依赖侧边栏是否打开。
//
// 位置不走 document 上的 DOM 事件：document 和页面主世界共享，页面自己的脚本也能派发同名事件，
// 伪造 bookKey 往存储里写任意 key，污染统计。内容脚本的 globalThis 在隔离世界里，页面脚本访问不到。
//
// manifest 里的顺序是 line-style.js、pace-core.js、legend.js、pace.js、content.js：
// content.js 加载时会同步扫描并上报一次位置，那时 DraPaceSink 必须已经注册，否则第一屏的位置会丢，要等第一次翻页才开始统计；
// 图例要用到 line-style.js 和 legend.js，它们必须排在本文件前面（缺少时只是没有图例，速度文字照常）。
// 下面的 PREFIX 是 config.js 里 STORAGE_PREFIX 的副本（paceKey 和 SETTINGS_KEY 都用它），改动 config.js 时必须同步修改这里。
(function () {
  'use strict';

  const core = globalThis.DraPace;
  if (!core) {
    console.warn('[dra] 没找到 DraPace，pace-core.js 需要排在 pace.js 前面');
    return;
  }

  const legend = globalThis.DraLegend;
  const lineStyle = globalThis.DraLineStyle;
  if (!legend || !lineStyle) console.warn('[dra] 没找到 DraLegend 或 DraLineStyle，没有阅读页图例');

  const PREFIX = 'dra:v1:';
  const SETTINGS_KEY = PREFIX + 'settings'; // config.js 里同名常量的副本
  const MAX_KEY_LEN = 200; // 书 key 的长度上限，超过的位置一律忽略
  const SPAN_CLASS = 'dra-pace'; // content.js 的 MutationObserver 也按这个类名忽略自己的变动
  const MARKER = '当前阅读至';
  const PCT_RE = /当前阅读至\s*(\d+(?:\.\d+)?)\s*%/;
  const MAX_LEVELS = 3; // 找宿主时，从文本节点的父元素算起最多看这么多层
  const DEBOUNCE_MS = 200; // DOM 变动后重新显示的去抖间隔
  const SAVE_INTERVAL_MS = 5000; // 两次写存储的最短间隔
  const SETTLE_MS = 350; // 翻页后再重新定位一次图例的延迟，等翻页动画结束

  let bookKey = null; // 当前书
  let tracker = null; // 当前书的追踪器；这本书的存储记录还没读回来之前为 null
  let loadSeq = 0; // 每次换书加一，用来丢弃已经过期的读取结果
  let pendingIds = null; // 记录还在读取时收到的最新一次可见页
  let lastIds = null; // 最近一次交给追踪器的可见页
  let lastPct = null; // 最近一次交给追踪器的百分比
  let hidden = document.visibilityState !== 'visible';
  let host = null; // 缓存的宿主元素（含"当前阅读至37%"的那个元素）
  let span = null; // 我们自己的 span.dra-pace
  let missingLogged = false;
  let observer = null;
  let renderTimer = null;
  let saveTimer = null;
  let lastSaveAt = 0;
  // 图例相关状态
  let settingsLoaded = false; // 设置还没读回来时不显示图例，免得用户关掉图例后每次刷新都闪一下
  let legendOn = true; // 设置里 highlight 和 legend 都没有关
  let legendScheme = lineStyle ? lineStyle.DEFAULT_SCHEME : null;
  let visibleIds = []; // 最近一次收到的可见页 id，图例用它取页面区域
  let layoutRaf = null;
  let settleTimer = null;
  let dirty = false; // 追踪器里有还没写进存储的数据
  let stopped = false;

  function alive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  function paceKey(key) {
    return `${PREFIX}pace:${key}`;
  }

  // ---------- 找进度那行字 ----------

  // 从含"当前阅读至"的文本节点往上找：第一个 textContent 里带完整进度（"当前阅读至37%"）的元素就是宿主。
  // 数字可能在兄弟节点里，所以要看父元素的 textContent，而不只是这个文本节点。
  function hostFromTextNode(node) {
    let el = node.parentElement;
    for (let i = 0; el && i < MAX_LEVELS; i++, el = el.parentElement) {
      if (PCT_RE.test(el.textContent)) return el;
    }
    return null;
  }

  // 遍历 body 下的文本节点，找含"当前阅读至"的那个。
  // 页块里每个字都是一个 svg text 节点，数量极大，所以整个跳过 svg 子树；脚本和样式里也不会有进度。
  function findHost() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          const tag = n.localName;
          const skip = tag === 'svg' || tag === 'script' || tag === 'style' || tag === 'noscript';
          return skip ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return n.nodeValue.includes(MARKER) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = hostFromTextNode(n);
      if (el) return el;
    }
    return null;
  }

  // 宿主缓存着，断开（被阅读器重新渲染掉）后才重新找。找不到时只在控制台打印一次，找到后再丢失可以再打一次。
  function getHost() {
    if (host && host.isConnected) return host;
    host = findHost();
    if (host) {
      missingLogged = false;
    } else if (!missingLogged) {
      missingLogged = true;
      console.log('[dra] 没找到"当前阅读至"');
    }
    return host;
  }

  // 直接读阅读器那行字里的数字，不自己算。读不到返回 null。
  function parsePct(el) {
    const m = PCT_RE.exec(el.textContent);
    return m ? parseFloat(m[1]) : null;
  }

  function readPct() {
    const h = getHost();
    return h ? parsePct(h) : null;
  }

  // ---------- 显示 ----------

  function removeSpan() {
    if (span && span.parentNode) span.remove();
  }

  // 确保 span 在宿主末尾。宿主里已经有一个 .dra-pace（比如扩展重新加载前旧脚本留下的）就直接用它，不再新建。
  function ensureSpan(h) {
    const existing = h.querySelector(':scope > .' + SPAN_CLASS);
    if (existing) {
      span = existing;
      return;
    }
    if (!span) {
      span = document.createElement('span');
      span.className = SPAN_CLASS; // 不设 style，字体颜色继承宿主；content.js 会观察 style 的变化
    }
    h.appendChild(span);
  }

  // 幂等：宿主被换掉、span 被冲掉时重新追加；文字没变就不写 DOM，
  // 这样即使观察器没有过滤掉自己的变动，也不会一直循环触发。
  function render() {
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    if (stopped) return;
    if (!alive()) {
      stop();
      return;
    }
    if (!tracker) {
      removeSpan(); // 换书后新书的记录还没读回来，不能留着上一本书的文字
      updateLegend(false); // 图例不依赖速度统计
      return;
    }
    const h = getHost();
    if (!h) {
      removeSpan();
      if (legend) legend.remove(); // 没有宿主就没有图例，不必再去找一遍宿主
      return;
    }
    const pct = parsePct(h);
    // 阅读器可能在翻页之后才更新百分比，晚于 content.js 上报位置。百分比变了就补报给追踪器；
    // 可见页集合没变时追踪器只处理百分比，不会当成又翻了一页。
    if (lastIds && pct !== null && pct !== lastPct) {
      lastPct = pct;
      tracker.view(lastIds, pct);
      dirty = true;
      scheduleSave();
    }
    const text = core.formatPace(tracker.summary(pct), pct);
    ensureSpan(h);
    if (span.textContent !== text) span.textContent = text;
    updateLegend(false);
  }

  function scheduleRender() {
    if (renderTimer !== null) clearTimeout(renderTimer);
    renderTimer = setTimeout(render, DEBOUNCE_MS);
  }

  // ---------- 图例 ----------

  // 同时满足才显示：找得到宿主、设置里 highlight 和 legend 都没有关、有 DraLegend 和 DraLineStyle；否则移除。
  // cachedOnly 为 true 时只用缓存的宿主，找不到也不去重新找、不移除（滚动和缩放时调用得很频繁，
  // 重新找宿主要遍历整个 body；宿主丢了由 render 处理）。
  // 图例出错不能影响速度文字，所以整个包在 try 里。
  function updateLegend(cachedOnly) {
    if (!legend || !lineStyle || stopped) return;
    try {
      const h = cachedOnly ? (host && host.isConnected ? host : null) : getHost();
      if (cachedOnly && !h) return;
      if (!h || !settingsLoaded || !legendOn) {
        legend.remove();
        return;
      }
      const paceSpan = span && span.isConnected && h.contains(span) ? span : null;
      legend.update({ host: h, paceSpan, pageIds: visibleIds, scheme: legendScheme });
    } catch (err) {
      console.warn('[dra] 图例出错', err);
    }
  }

  // 滚动和缩放时重新定位，用 requestAnimationFrame 节流，一帧最多一次。
  function scheduleLayout() {
    if (stopped || layoutRaf !== null) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = null;
      if (stopped) return;
      if (!alive()) {
        stop();
        return;
      }
      updateLegend(true);
    });
  }

  function applySettings(s) {
    settingsLoaded = true;
    legendOn = !s || (s.highlight !== false && s.legend !== false);
    legendScheme = lineStyle ? lineStyle.resolveScheme(s && s.lineScheme) : null;
  }

  function onStorageChanged(changes, area) {
    if (stopped || area !== 'local' || !changes[SETTINGS_KEY]) return;
    applySettings(changes[SETTINGS_KEY].newValue);
    updateLegend(false);
  }

  // ---------- 存储 ----------

  function load(key) {
    const k = paceKey(key);
    return Promise.resolve()
      .then(() => chrome.storage.local.get(k))
      .then((obj) => (obj && obj[k]) || null)
      .catch(() => null);
  }

  // 立刻把追踪器写进存储（没有新数据时什么都不做）。追踪器还没读回来时 tracker 为 null，所以不会覆盖存储里的旧数据。
  function flushSave() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!tracker || bookKey === null || !dirty) return;
    dirty = false;
    lastSaveAt = Date.now();
    try {
      Promise.resolve(chrome.storage.local.set({ [paceKey(bookKey)]: tracker.saved() })).catch(() => {});
    } catch (e) {
      // 扩展被重新加载后会同步抛出 Extension context invalidated，忽略
    }
  }

  // 最多每 SAVE_INTERVAL_MS 写一次：距离上次写入不到这个间隔时，定时到点再写（这样最后一次变化也一定会写）。
  function scheduleSave() {
    if (saveTimer !== null) return;
    const wait = Math.max(0, SAVE_INTERVAL_MS - (Date.now() - lastSaveAt));
    saveTimer = setTimeout(flushSave, wait);
  }

  // ---------- 位置和换书 ----------

  function feed(ids) {
    const pct = readPct();
    tracker.view(ids, pct);
    lastIds = ids.slice();
    lastPct = pct;
    dirty = true;
    scheduleSave();
  }

  // 换书：先保存旧书，再加载新书。新书的记录读回来之前 tracker 为 null，期间收到的位置只留最新一次，读回来后补上。
  function switchBook(key) {
    flushSave();
    bookKey = key;
    tracker = null;
    pendingIds = null;
    lastIds = null;
    lastPct = null;
    dirty = false;
    removeSpan(); // 新书的记录读回来之前，不能留着上一本书的文字
    const seq = ++loadSeq;
    load(key).then((saved) => {
      if (stopped || seq !== loadSeq) return; // 读取期间又换书了，这份结果已经过期
      tracker = core.createPaceTracker({ now: Date.now, saved });
      tracker.setHidden(hidden);
      lastSaveAt = Date.now(); // 刚读回来的数据不用马上写回去
      if (pendingIds) {
        const ids = pendingIds;
        pendingIds = null;
        feed(ids);
      }
      render();
    });
  }

  // 由 content.js 在每次可见页变化时调用。参数不可信，格式不对就忽略：
  // 书 key 必须是非空字符串、长度不超过 MAX_KEY_LEN，可见页必须是字符串数组。
  function onPosition(key, ids) {
    if (stopped) return;
    if (typeof key !== 'string' || key === '' || key.length > MAX_KEY_LEN) return;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return;
    if (!alive()) {
      stop();
      return;
    }
    if (key !== bookKey) switchBook(key);
    visibleIds = ids.slice();
    // 翻页有动画时，这一刻页块可能还在移动，过一会儿再定位一次
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      updateLegend(true);
    }, SETTLE_MS);
    if (!tracker) {
      pendingIds = ids.slice();
      updateLegend(false);
      return;
    }
    feed(ids);
    render();
  }

  const sink = { onPosition };

  function onVisibility() {
    hidden = document.visibilityState !== 'visible';
    if (tracker) tracker.setHidden(hidden);
  }

  function onPageHide() {
    flushSave();
  }

  // ---------- 观察 DOM ----------

  // 变动发生在自己的 span 里面（换文字），或者只是把自己的 span 追加进宿主，都不需要重新显示。
  // span 被移除的变动不在此列：可能是阅读器重新渲染把它冲掉了，要重新追加。
  function inPace(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return Boolean(el && el.closest && el.closest('.' + SPAN_CLASS));
  }
  function isOwnMutation(m) {
    if (inPace(m.target)) return true;
    if (m.type !== 'childList' || m.removedNodes.length > 0) return false;
    return m.addedNodes.length > 0 && [...m.addedNodes].every((n) => n.nodeType === 1 && n.classList.contains(SPAN_CLASS));
  }

  function stop() {
    stopped = true;
    if (observer) observer.disconnect();
    if (renderTimer !== null) clearTimeout(renderTimer);
    if (saveTimer !== null) clearTimeout(saveTimer);
    renderTimer = null;
    saveTimer = null;
    if (layoutRaf !== null) cancelAnimationFrame(layoutRaf);
    if (settleTimer !== null) clearTimeout(settleTimer);
    layoutRaf = null;
    settleTimer = null;
    if (globalThis.DraPaceSink === sink) delete globalThis.DraPaceSink;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('scroll', scheduleLayout, true);
    window.removeEventListener('resize', scheduleLayout);
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch (e) {
      // 扩展被重新加载后 chrome.storage 可能已经不可用，忽略
    }
    removeSpan(); // 扩展被重新加载或卸载后，旧脚本留下的文字不会再更新，撤掉它
    if (legend) legend.remove(); // 图例同理
  }

  function init() {
    globalThis.DraPaceSink = sink;
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    // scroll 要用 capture：阅读器的滚动容器不一定是 window，scroll 事件不冒泡，只有捕获阶段才收得到
    window.addEventListener('scroll', scheduleLayout, { capture: true, passive: true });
    window.addEventListener('resize', scheduleLayout);

    // 图例要看设置里的 highlight、legend、lineScheme。先监听变化，再读一次当前值；
    // 监听先收到了变化，就不再用读回来的值覆盖它。
    chrome.storage.onChanged.addListener(onStorageChanged);
    Promise.resolve()
      .then(() => chrome.storage.local.get(SETTINGS_KEY))
      .then((obj) => (obj && obj[SETTINGS_KEY]) || null)
      .catch(() => null)
      .then((s) => {
        if (stopped || settingsLoaded) return;
        applySettings(s);
        updateLegend(false);
      });

    // 观察整个 body，不只是宿主：阅读器更新百分比时可能整个替换宿主元素，挂在旧宿主上的观察器就失效了。
    observer = new MutationObserver((mutations) => {
      if (stopped || mutations.every(isOwnMutation)) return;
      if (!alive()) {
        stop();
        return;
      }
      scheduleRender();
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  }

  init();
})();

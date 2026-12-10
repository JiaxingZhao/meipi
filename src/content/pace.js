// 内容脚本（classic script，整个文件包在 IIFE 里）。
// 职责：在阅读器左下角"当前阅读至37%"后面接一段阅读速度和剩余时间的文字，并把统计记录存进 chrome.storage.local；
// 同时负责同一行右侧的划线图例（图例的几何和 DOM 在 legend.js 的 DraLegend，什么时候显示、什么时候重新定位由这里决定）。
// 进度来源是阅读器页脚的全书页码（"209 / 353"，双栏时有两个，取较大的那个），不是"当前阅读至x%"：
// 那个百分比和页码对不上，改窗口宽度后还会跳。页码由本文件直接从页脚读（readPos），
// 翻页时机由 content.js 调用 globalThis.DraPaceSink.onPosition(bookKey, visiblePageIds) 通知
// （书 key 的判定只有 content.js 那一份，这里不再自己算；可见页只用来定位图例），页脚晚于它更新时，由 DOM 变动触发的 render 补上。
// 计算在 pace-core.js 的 DraPace 里。本文件只管 DOM 和存储，不调用任何接口，不依赖侧边栏是否打开。
//
// 计时条件：页面可见（document.visibilityState）、屏幕没有锁定，两者同时成立才计时（active），否则暂停。
// 阅读页所在的 Chrome 窗口失去焦点（切到别的程序）但页面仍在屏幕上时不暂停：用户可能在别处记笔记或停下来想，
// 这段时间照样计，只是单独累计，每一屏最多算 PACE.maxAwaySecPerScreen 秒（追踪器的 setAway）。
// 页面完全被别的窗口挡住或最小化时 document.visibilityState 是 hidden，仍然暂停。
// 窗口焦点和锁屏只有后台脚本（background.js）能知道：它监听这两个事件，发 dra:attention 消息过来；
// 刚加载时本文件发 dra:attention? 问一次。问不到时 focused 为 true、locked 为 false，行为和没有这个功能时一样。
// 电脑休眠时页面里的定时器也停了，没有事件可以收；所以计时期间（失去焦点期间也一样）每 5 秒记一次心跳，发现两次心跳隔了很久，
// 就把中间那段从计时里扣掉（让追踪器回溯到上一次心跳暂停，再从现在恢复）。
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
  const PCT_RE = /当前阅读至\s*(\d+(?:\.\d+)?)\s*%/; // 只用来认出宿主元素，不读它的数字
  const FOOTER_SELECTORS = ['.iget-reader-footer-pages', '.book-pages .page']; // 页脚的全书页码；工具栏的只在这次页面加载里一直没见过页脚时用
  const POS_RE = /(\d+)\s*\/\s*(\d+)/g; // "209 / 353"
  const MAX_LEVELS = 3; // 找宿主时，从文本节点的父元素算起最多看这么多层
  const DEBOUNCE_MS = 200; // DOM 变动后重新显示的去抖间隔
  const SAVE_INTERVAL_MS = 5000; // 两次写存储的最短间隔
  const SETTLE_MS = 350; // 翻页后再重新定位一次图例的延迟，等翻页动画结束
  const HEARTBEAT_MS = 5000; // 计时期间的心跳间隔
  const SLEEP_GAP_MS = 30000; // 两次心跳隔了超过这么久，判定电脑休眠过。这两个常量不放进 pace-core.js 的 PACE（config.js 里有 PACE 的副本）
  // 下面两个是 src/lib/attention.js 里同名常量的副本（内容脚本不能 import），改动那边时必须同步修改这里
  const ATTENTION_MSG = 'dra:attention'; // 后台推来的消息：{ type, focused, locked }
  const ATTENTION_QUERY = 'dra:attention?'; // 刚加载时问后台要一次当前状态

  let bookKey = null; // 当前书
  let tracker = null; // 当前书的追踪器；这本书的存储记录还没读回来之前为 null
  let loadSeq = 0; // 每次换书加一，用来丢弃已经过期的读取结果
  let pendingFeed = false; // 记录还在读取时收到过位置通知，读回来之后补一次
  let lastPos = null; // 最近一次交给追踪器的位置 { page, total }，读不到时为 null
  let footerSeen = false; // 这次页面加载里见过页脚的页码元素没有，见过之后不再用工具栏的页码（见 readPos）
  // 计时条件的三个来源：页面可见、窗口焦点、锁屏。页面可见和没锁屏决定暂停与否，窗口焦点决定追踪器按专注还是离开计时。
  // focused 和 locked 在收到后台的消息之前用默认值：有焦点、没锁屏。
  let visible = document.visibilityState === 'visible';
  let focused = true;
  let locked = false;
  let active = visible; // 当前是不是在计时：visible && !locked，只在 refreshActive 里更新；窗口有没有焦点不影响它
  let away = false; // 窗口失去焦点（!focused），已经通知给追踪器的状态，只在 refreshFocus 里更新
  let attentionPushed = false; // 收到过后台推来的状态；之后迟到的询问回复是过期的，不再采用
  let lastBeat = Date.now(); // 最近一次确认页面在正常运行的时间
  let beatTimer = null;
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

  // 从页脚读全书页码，读不到返回 null。
  // 页脚里有一个或两个页码（双栏时是左右两栏结束处的页码，如"209 / 353"和"211 / 353"），page 取其中最大的，total 取斜杠后面的总页数。
  // 两个页码是各自独立的子元素，textContent 拼起来可能没有分隔，成了"209 / 353211 / 353"，
  // 整段去匹配会把 353211 当成总页数，所以有子元素时每个子元素单独匹配。
  // 没有匹配、数字不是正整数、几个页码的总页数不一致、页码大于总页数，都当作读不到。
  // 工具栏的页码只在这次页面加载里一直没见过页脚时才用：工具栏显示的是左栏的页码，页脚取的是右栏的，
  // 两处混用的话，页脚短暂找不到的那一下会读成往回 2 页、再往前 2 页，记出一个不准的样本。
  function readPos() {
    let el = document.querySelector(FOOTER_SELECTORS[0]);
    if (el) footerSeen = true;
    else if (!footerSeen) el = document.querySelector(FOOTER_SELECTORS[1]);
    if (!el) return null;
    const texts = el.children && el.children.length > 0 ? Array.from(el.children, (c) => c.textContent) : [el.textContent];
    let page = 0;
    let total = 0;
    let found = false;
    for (const text of texts) {
      for (const m of String(text).matchAll(POS_RE)) {
        const p = Number(m[1]);
        const t = Number(m[2]);
        if (!Number.isSafeInteger(p) || !Number.isSafeInteger(t) || p <= 0 || t <= 0 || p > t) return null;
        if (found && t !== total) return null;
        found = true;
        total = t;
        page = Math.max(page, p);
      }
    }
    return found ? { page, total } : null;
  }

  function samePos(a, b) {
    if (a === null || b === null) return a === b;
    return a.page === b.page && a.total === b.total;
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
    // 阅读器可能在翻页之后才更新页脚的页码，晚于 content.js 上报位置。页码变了就补报给追踪器。
    // 这一步放在找宿主之前：找不到"当前阅读至"只影响显示，不能让统计漏掉翻页。
    syncPos();
    const h = getHost();
    if (!h) {
      removeSpan();
      if (legend) legend.remove(); // 没有宿主就没有图例，不必再去找一遍宿主
      return;
    }
    const text = core.formatPace(tracker.summary());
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

  // 读页脚的位置，和上次交给追踪器的不同就补报一次（读不到也是一种变化）。
  // 位置没变（重新分页、翻页通知先于页脚更新）时什么都不做，追踪器里当前这一屏接着计时。
  // 追踪器可能因此结算上一屏，所以先扣掉可能的休眠。
  function syncPos() {
    const pos = readPos();
    if (samePos(pos, lastPos)) return;
    checkGap();
    lastPos = pos;
    tracker.view(pos);
    dirty = true;
    scheduleSave();
  }

  // 换书：先保存旧书，再加载新书。新书的记录读回来之前 tracker 为 null，期间收到过位置通知的话，读回来后补一次。
  function switchBook(key) {
    flushSave();
    bookKey = key;
    tracker = null;
    pendingFeed = false;
    lastPos = null;
    dirty = false;
    removeSpan(); // 新书的记录读回来之前，不能留着上一本书的文字
    const seq = ++loadSeq;
    load(key).then((saved) => {
      if (stopped || seq !== loadSeq) return; // 读取期间又换书了，这份结果已经过期
      tracker = core.createPaceTracker({ now: Date.now, saved });
      tracker.setHidden(!active);
      tracker.setAway(away);
      lastSaveAt = Date.now(); // 刚读回来的数据不用马上写回去
      if (pendingFeed) {
        pendingFeed = false;
        syncPos();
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
    checkGap(); // 翻页会让追踪器按现在的时间结算上一屏，先把休眠的那段扣掉
    if (key !== bookKey) switchBook(key);
    visibleIds = ids.slice();
    // 翻页有动画时，这一刻页块可能还在移动，过一会儿再定位一次
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      updateLegend(true);
    }, SETTLE_MS);
    if (!tracker) {
      pendingFeed = true;
      updateLegend(false);
      return;
    }
    syncPos();
    render();
  }

  const sink = { onPosition };

  // ---------- 计时条件 ----------

  // 窗口有没有焦点不在这里：失去焦点期间照样计时，心跳和休眠检测也照常跑，只是追踪器把这段单独累计（见 refreshFocus）。
  function isActive() {
    return visible && !locked;
  }

  // 暂停的原因，写日志用。
  function pauseReasons() {
    const reasons = [];
    if (!visible) reasons.push('页面不可见');
    if (locked) reasons.push('屏幕已锁定');
    return reasons.join('、');
  }

  // 每屏离开时长的上限，写日志用："5 分钟"，不是整分钟时用秒。
  function awayLimitText() {
    const sec = core.PACE.maxAwaySecPerScreen;
    return sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec} 秒`;
  }

  // 计时中且距离上次确认页面正常运行已经超过 SLEEP_GAP_MS：电脑休眠过。
  // 先让追踪器在上次的时间点暂停，再从现在恢复，中间那段不计。
  // 没有休眠时只是把 lastBeat 更新到现在。
  // 休眠结束后，到达这里的第一个事件可能是心跳，也可能是翻页、可见性变化、后台的锁屏或焦点消息，
  // 这些事件处理前都要先调用它：否则追踪器会按现在的时间暂停或结算，把休眠的那段算进去，之后心跳停了也就查不出来。
  function checkGap() {
    if (!active) return;
    const now = Date.now();
    const gap = now - lastBeat;
    if (gap > SLEEP_GAP_MS) {
      console.info(`[dra] 检测到休眠 ${Math.round(gap / 1000)} 秒，这段不计`);
      if (tracker) {
        tracker.setHidden(true, lastBeat);
        tracker.setHidden(false, now);
      }
    }
    lastBeat = now;
  }

  function onBeat() {
    if (stopped) return;
    if (!alive()) {
      stop(); // 扩展被重新加载后，旧脚本的定时器还会继续跑
      return;
    }
    checkGap();
  }

  function startBeat() {
    if (beatTimer === null) beatTimer = setInterval(onBeat, HEARTBEAT_MS);
  }

  function stopBeat() {
    if (beatTimer !== null) {
      clearInterval(beatTimer);
      beatTimer = null;
    }
  }

  // 重新汇总三个来源。计时状态真的变了才处理：通知追踪器、起停心跳、打一行日志。
  // 变成计时状态时把 lastBeat 重置到现在：暂停期间心跳停了，不重置的话恢复后的第一次检查会把暂停的那段误判成休眠。
  function refreshActive() {
    const next = isActive();
    if (next === active) return;
    active = next;
    if (active) {
      lastBeat = Date.now();
      startBeat();
      console.info('[dra] 计时恢复');
    } else {
      stopBeat();
      console.info(`[dra] 计时暂停：${pauseReasons()}`);
    }
    if (tracker) tracker.setHidden(!active);
  }

  // 窗口焦点变化：通知追踪器离开状态变了，打一行日志。状态真的变了才处理，和计时暂停、恢复的日志是两回事。
  function refreshFocus() {
    const next = !focused;
    if (next === away) return;
    away = next;
    console.info(away ? `[dra] 窗口失去焦点，每屏最多再计 ${awayLimitText()}` : '[dra] 窗口恢复焦点');
    if (tracker) tracker.setAway(away);
  }

  // 暂停、恢复的处理在前，焦点的处理在后：两个同时变时（比如锁屏的同时窗口失去焦点），日志按这个顺序出现。
  function setAttention(nextFocused, nextLocked) {
    checkGap(); // 先扣掉可能的休眠，再按新状态暂停
    focused = nextFocused;
    locked = nextLocked;
    refreshActive();
    refreshFocus();
  }

  function onVisibility() {
    if (stopped) return;
    checkGap();
    visible = document.visibilityState === 'visible';
    refreshActive();
  }

  // 后台推来的状态。参数不可信：只认本扩展发的消息，focused 和 locked 必须是布尔值。
  // 其他类型的消息一律不处理、不回复、返回 false，不能影响 content.js 自己的消息处理。
  function onAttention(msg, sender) {
    if (stopped || !msg || msg.type !== ATTENTION_MSG) return false;
    if (!alive() || !sender || sender.id !== chrome.runtime.id) return false;
    if (typeof msg.focused !== 'boolean' || typeof msg.locked !== 'boolean') return false;
    attentionPushed = true;
    setAttention(msg.focused, msg.locked);
    return false;
  }

  // 刚加载时问后台要一次当前状态。问不到（报错、没回复、格式不对）就保持默认值；
  // 询问期间后台已经推来状态的话，回复是旧的，丢掉。
  function askAttention() {
    try {
      Promise.resolve(chrome.runtime.sendMessage({ type: ATTENTION_QUERY }))
        .then((reply) => {
          if (stopped || attentionPushed || !reply || reply.type !== ATTENTION_MSG) return;
          if (typeof reply.focused !== 'boolean' || typeof reply.locked !== 'boolean') return;
          setAttention(reply.focused, reply.locked);
        })
        .catch(() => {});
    } catch (e) {
      // 扩展被重新加载后会同步抛出 Extension context invalidated，忽略
    }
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
    stopBeat();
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
    try {
      chrome.runtime.onMessage.removeListener(onAttention);
    } catch (e) {
      // 同上，chrome.runtime 可能已经不可用，忽略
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

    // 窗口焦点和锁屏：监听后台推来的状态，再问一次当前的。心跳只在计时期间跑。
    chrome.runtime.onMessage.addListener(onAttention);
    lastBeat = Date.now();
    if (active) startBeat();
    askAttention();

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

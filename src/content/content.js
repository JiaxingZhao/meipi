// 内容脚本（classic script，不是 module，所以整个文件包在 IIFE 里）。
// 职责：读阅读页 DOM、把页数据上报给侧边栏、按分析结果在正文上画高亮、导出样本。
// 不修改任何 text 节点，也不调用页面接口。
// 阅读器的全书页码表和这本书的公开信息（书名、作者、分类、简介）也不是本文件读的：
// 它们来自 static-pages.js（跑在页面主环境，读阅读器自己已经拿到的数据），
// 通过 window.postMessage 交给本文件，再转给侧边栏。
//
// 本文件不能 import src/lib/config.js，下面的常量是 config.js 里同名定义的副本：
//   PREFIX / SETTINGS_KEY / RESULT_PREFIX、MSG、PAGE_ID_RE、HIGHLIGHT
// 改动 config.js 里的这些值时，必须同步修改这里。
// 另外 STATIC_PAGES_SOURCE、STATIC_PAGES_REQUEST 是 static-pages.js 里同名常量的副本，
// BOOK_INFO_SOURCE 是 static-pages.js 里 INFO_SOURCE 的副本，BOOK_INFO_MAX 是 config.js 里 BOOK_INFO_LIMITS 的副本，
// STATIC_PAGES_MAX 是 points.js 里页码表项数上限的副本，改动时也要同步，测试里有对照。
// 划线的颜色、线型、线宽和几何参数不在这里：它们全部来自 line-style.js 的 globalThis.DraLineStyle
// （manifest 里排在本文件前面），config.js 里没有副本。
// 结果里的 spans 只是模型给出的候选划线句，画哪些由 mark-select.js 的 globalThis.DraMarkSelect 按设置里的
// 划线比例 markRatio 选出（manifest 里同样排在本文件前面）。
(function () {
  'use strict';

  const PREFIX = 'dra:v1:';
  const SETTINGS_KEY = PREFIX + 'settings';
  const RESULT_PREFIX = PREFIX + 'result:';
  const MSG = {
    PAGES: 'dra:pages',
    POSITION: 'dra:position',
    SNAPSHOT: 'dra:snapshot',
    EXPORT: 'dra:export',
    PING: 'dra:ping',
    STATIC_PAGES: 'dra:static-pages',
    BOOK_INFO: 'dra:book-info',
  };
  const PAGE_ID_RE = /^(.+?\.x?html)-(\d+)-(\d+)$/;
  // 正文上只分两档：每段的关键句（结果里的 spans 经过 mark-select.js 按比例选出的那些）画下划线；可跳过的段落变淡。
  // 段落整体不画线，论据、案例、核心论点的类别看侧边栏。
  // 关键句按类型（claim 观点、method 方法、fact 事实）画线，颜色和线型由设置里的配色方案决定（见 line-style.js）；
  // 重要度为 3 级的重点句不加粗，改用方案里 top 的颜色。
  // 不用底色填充，因为阅读器有白、米黄、护眼绿等多种背景，填充色叠上去容易发脏。
  // 这里只留遮罩和竖条的参数。
  const HIGHLIGHT = {
    veilOpacity: 0.6, // 可跳过段落的遮罩不透明度，遮罩颜色取页面背景色
    skipBar: { rgb: '128,128,128', opacity: 0.45 },
    barWidth: 2,
    barOffset: 6,
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DEBOUNCE_MS = 250; // 防抖间隔
  const VISIBLE_RATIO = 0.3; // 页块与视口的交集面积超过页块面积的这个比例，算当前可见
  const LINE_TOLERANCE = 2; // 画高亮时，y 差不超过它算同一行
  const STATIC_PAGES_SOURCE = 'dra-static-pages'; // static-pages.js 发来的消息的 source
  const STATIC_PAGES_REQUEST = 'dra-static-pages-request'; // 向 static-pages.js 要一次表
  const STATIC_PAGES_MAX = 20000; // 页码表最多这么多项，超过的消息丢掉
  const BOOK_INFO_SOURCE = 'dra-book-info'; // static-pages.js 里 INFO_SOURCE 的副本：它发来的书籍信息消息的 source
  // 书籍信息各字段的字符数上限，config.js 里 BOOK_INFO_LIMITS 的副本
  const BOOK_INFO_MAX = { title: 200, author: 100, category: 50, intro: 500 };

  // 已发送的页块 id。只关心新出现的 id，所以 Relingo 等插件对页块的改动不会造成重复上报。
  // 页块离开页面后，它的 id 会从集合里去掉（见 scan）。
  let sent = new Set();
  let sentBookKey = null;
  let lastVisibleKey = null;
  let timer = null;
  let observer = null;
  // 最近一次收到的阅读器页码表，以及收到时所在的书（换了书就不再给出，见 currentStaticPages）。
  let staticPages = null;
  let staticPagesJson = '';
  let staticPagesBookKey = null;
  // 最近一次收到的书籍信息，以及收到时所在的书（换了书就不再给出，见 currentBookInfo）。
  let bookInfo = null;
  let bookInfoJson = '';
  let bookInfoBookKey = null;

  // 划线配色方案的样式来源。没有它时（manifest 顺序不对）不画线，其余功能照常。
  const LS = globalThis.DraLineStyle;
  if (!LS) console.warn('[dra] 没找到 DraLineStyle，line-style.js 需要排在 content.js 前面，正文不画线');

  // 选句：从候选划线句里按比例选出要画的。没有它时（manifest 顺序不对）不画线，其余功能照常。
  const MS = globalThis.DraMarkSelect;
  if (!MS) console.warn('[dra] 没找到 DraMarkSelect，mark-select.js 需要排在 content.js 前面，正文不画线');

  // 高亮相关状态
  let highlightOn = true;
  let lineScheme = LS ? LS.DEFAULT_SCHEME : null; // 当前配色方案 id，只由设置里的 lineScheme 决定
  let markRatio = MS ? MS.DEFAULT_RATIO : null; // 当前划线比例，只由设置里的 markRatio 决定
  // 一个结果对象在当前比例下选出的 spans：drawLayers 每个页块都要用，同一章的结果只算一次。
  // 键是结果对象本身，结果被替换（存储变化）后自然重算；比例变了也重算。
  const selectedCache = new WeakMap();
  let drawn = new WeakSet(); // 已画过高亮的 svg。页块重新出现时 svg 是新元素，自然会重画
  const resultCache = new Map(); // result key -> 结果对象，或 null（没有结果）
  const resultLoading = new Set();

  function alive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  // 书的识别集中在这里。key 的推导方式还没确认，侧边栏调试视图里会显示出来。
  function getBook() {
    const params = new URLSearchParams(location.search);
    let key = null;
    for (const name of ['id', 'enid', 'bid', 'book_id']) {
      const v = params.get(name);
      if (v) {
        key = v;
        break;
      }
    }
    if (!key) key = location.pathname;
    return { key, title: document.title || '', url: location.href };
  }

  function num(el, name, fallback) {
    const v = parseFloat(el.getAttribute(name));
    return Number.isFinite(v) ? v : fallback;
  }

  function utf8Length(ch) {
    return new TextEncoder().encode(ch).length;
  }

  // 所有页块：div.book-chapter-wrapper 下面 id 符合页块格式的直接子 div。
  function pageBlocks() {
    const out = [];
    for (const el of document.querySelectorAll('div.book-chapter-wrapper > div[id]')) {
      const m = PAGE_ID_RE.exec(el.id);
      if (m) out.push({ el, m });
    }
    return out;
  }

  // 提取一个页块的数据。页块里还没有任何 text[offset] 或 image[offset] 时返回 null
  // （内容可能还没渲染，调用方不要把它记为已发送）。
  function extractPage(el) {
    const m = PAGE_ID_RE.exec(el.id);
    if (!m) return null;
    const svg = el.querySelector('svg');
    if (!svg) return null;
    const textEls = svg.querySelectorAll('text[offset]');
    const imageEls = svg.querySelectorAll('image[offset]');
    if (textEls.length === 0 && imageEls.length === 0) return null;

    const glyphs = [];
    for (const t of textEls) {
      const o = parseInt(t.getAttribute('offset'), 10);
      if (!Number.isFinite(o)) continue;
      const c = t.textContent || '';
      const y = num(t, 'y', 0);
      const h = num(t, 'height', 0);
      const style = t.getAttribute('style') || '';
      const fsMatch = /font-size:\s*([\d.]+)px/.exec(style);
      glyphs.push({
        o,
        l: parseInt(t.getAttribute('len'), 10) || utf8Length(c),
        c,
        x: num(t, 'x', 0),
        y,
        w: num(t, 'width', 0),
        t: t.hasAttribute('top') ? num(t, 'top', y - h * 0.85) : y - h * 0.85,
        h,
        fs: fsMatch ? parseFloat(fsMatch[1]) : h,
      });
    }
    const images = [];
    for (const im of imageEls) {
      const o = parseInt(im.getAttribute('offset'), 10);
      if (!Number.isFinite(o)) continue;
      images.push({ o, x: num(im, 'x', 0), y: num(im, 'y', 0), w: num(im, 'width', 0), h: num(im, 'height', 0) });
    }

    // 页块 id 最后那个数是这一页顶端在章内的像素位置：章节第一页是 0，第二页是页高，依此类推，
    // 所以章内页序号 = 它除以页高，第一页是 0。
    // v0.25 以前把它当成页底，序号多减了 1，第一页算成 -1、第二页算成 0；分段把序号为 0 的页当成章首，
    // 侧边栏拿到的页从第二页开始时，第二页页首接着第一页的半截段落被当成完整段落发给了模型。
    const beginOffset = parseInt(m[2], 10);
    const pxTop = parseInt(m[3], 10);
    const pageHeight = num(svg, 'height', 0);
    return {
      pageId: el.id,
      chapterId: m[1],
      beginOffset,
      pxTop,
      pageHeight,
      pageIndex: pageHeight > 0 ? Math.round(pxTop / pageHeight) : null,
      glyphs,
      images,
    };
  }

  function send(message) {
    try {
      const p = chrome.runtime.sendMessage(message);
      // 侧边栏没开时会报 Receiving end does not exist；扩展重新加载后会报 Extension context invalidated
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {
      // 同步抛出的情况同样忽略
    }
  }

  // 当前可见的页块：与视口的交集面积超过页块面积的 30%。
  function visibleBlocks(blocks) {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const out = [];
    for (const b of blocks) {
      const r = b.el.getBoundingClientRect();
      const area = r.width * r.height;
      if (!(area > 0)) continue;
      const ix = Math.min(r.right, vw) - Math.max(r.left, 0);
      const iy = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (ix <= 0 || iy <= 0) continue;
      if ((ix * iy) / area > VISIBLE_RATIO) out.push(b);
    }
    return out;
  }

  function positionOf(blocks) {
    const vis = visibleBlocks(blocks);
    return {
      chapterId: vis.length ? vis[0].m[1] : null,
      visiblePageIds: vis.map((b) => b.el.id),
    };
  }

  // ---------- 阅读器的全书页码表和书籍信息 ----------

  // 接收 static-pages.js 发来的消息：页码表和书籍信息。
  function onWindowMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data) return;
    if (data.source === STATIC_PAGES_SOURCE) onStaticPagesMessage(data);
    else if (data.source === BOOK_INFO_SOURCE) onBookInfoMessage(data);
  }

  // 页码表：记下最新的，和上一份不同时转给侧边栏。
  // 页面自己的脚本也能伪造这条消息，但它只会影响侧边栏显示的页码，而且侧边栏会再校验，所以可以接受。
  function onStaticPagesMessage(data) {
    const pages = data.pages;
    if (!Array.isArray(pages) || pages.length > STATIC_PAGES_MAX) return;
    let json;
    try {
      json = JSON.stringify(pages);
    } catch (err) {
      return;
    }
    const book = getBook();
    if (staticPages && book.key === staticPagesBookKey && pages.length === staticPages.length && json === staticPagesJson) return;
    staticPages = pages;
    staticPagesJson = json;
    staticPagesBookKey = book.key;
    send({ type: MSG.STATIC_PAGES, book, pages });
  }

  // 最近一次收到的页码表。换了一本书之后旧书的表不能再给出，没有表时返回 null。
  function currentStaticPages() {
    return staticPages && staticPagesBookKey === getBook().key ? staticPages : null;
  }

  // 字符串字段：不是字符串的当空串，去掉首尾空白，最多取 max 个字符（按字符数，不把代理对截成两半）。
  function infoText(value, max) {
    if (typeof value !== 'string') return '';
    return Array.from(value.trim()).slice(0, max).join('').trim();
  }

  // 书籍信息：整理成四个字符串字段，和上一份（同一本书）相同就不发。四项都为空时没有信息，不发。
  // 页面自己的脚本也能伪造这条消息，它只会影响侧边栏判断这本书适不适合逐段分析，而且侧边栏会再校验，所以可以接受。
  function onBookInfoMessage(data) {
    const raw = data.info;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const info = {};
    for (const name of Object.keys(BOOK_INFO_MAX)) info[name] = infoText(raw[name], BOOK_INFO_MAX[name]);
    if (!info.title && !info.author && !info.category && !info.intro) return;
    const json = JSON.stringify(info);
    const book = getBook();
    if (bookInfo && book.key === bookInfoBookKey && json === bookInfoJson) return;
    bookInfo = info;
    bookInfoJson = json;
    bookInfoBookKey = book.key;
    send({ type: MSG.BOOK_INFO, book, info });
  }

  // 最近一次收到的书籍信息，换了一本书之后不再给出，没有时返回 null。
  function currentBookInfo() {
    return bookInfo && bookInfoBookKey === getBook().key ? bookInfo : null;
  }

  function reportPosition(book, blocks) {
    const pos = positionOf(blocks);
    const key = pos.visiblePageIds.join('|');
    if (key === lastVisibleKey) return;
    lastVisibleKey = key;
    if (pos.chapterId === null) return; // 没有可见页时没有可报告的章节
    // 先把位置交给 pace.js（同一个隔离世界里的另一个内容脚本，靠共享的 globalThis 对接），它用来算阅读速度。
    // 不用 document 上的 DOM 事件：document 和页面主世界共享，页面自己的脚本也能派发同名事件来伪造位置。
    // 放在 send 之前，和侧边栏有没有打开、消息发不发得出去都无关；pace 出错也不能影响下面的上报。
    try {
      if (globalThis.DraPaceSink) globalThis.DraPaceSink.onPosition(book.key, pos.visiblePageIds);
    } catch (err) {
      // 忽略
    }
    send({ type: MSG.POSITION, book, chapterId: pos.chapterId, visiblePageIds: pos.visiblePageIds });
  }

  // ---------- 高亮 ----------

  function resultKeyOf(bookKey, chapterId) {
    return `${RESULT_PREFIX}${bookKey}:${chapterId}`;
  }

  // 取结果。还没加载过时发起一次异步读取，读完后触发重新扫描；返回 undefined 表示还在加载。
  function getResult(bookKey, chapterId) {
    const key = resultKeyOf(bookKey, chapterId);
    if (resultCache.has(key)) return resultCache.get(key);
    if (!resultLoading.has(key)) {
      resultLoading.add(key);
      Promise.resolve(chrome.storage.local.get(key))
        .then((obj) => {
          resultCache.set(key, (obj && obj[key]) || null);
        })
        .catch(() => {
          resultCache.set(key, null);
        })
        .then(() => {
          resultLoading.delete(key);
          schedule();
        });
    }
    return undefined;
  }

  function makeG(className) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', className);
    g.setAttribute('pointer-events', 'none');
    return g;
  }

  // 颜色一律用属性设置，不碰 style，避免触发自己的 style 观察。
  function addRect(parent, x, y, w, h, color) {
    const r = document.createElementNS(SVG_NS, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(Math.max(0, w)));
    r.setAttribute('height', String(Math.max(0, h)));
    r.setAttribute('fill', `rgb(${color.rgb})`);
    r.setAttribute('fill-opacity', String(color.opacity));
    parent.appendChild(r);
  }

  // 数值写进 svg 属性前保留两位小数，不留一长串浮点数。
  function fmt(n) {
    return String(Math.round(n * 100) / 100);
  }

  // 只有描边的 svg 元素（line 或 path）。st 是 DraLineStyle.typeStyle 的返回值。颜色用属性设置，理由同 addRect。
  function strokeEl(tag, width, st) {
    const el = document.createElementNS(SVG_NS, tag);
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', `rgb(${st.rgb})`);
    el.setAttribute('stroke-opacity', String(st.opacity));
    el.setAttribute('stroke-width', fmt(width));
    return el;
  }

  // 在一行上画一条划线。l 是 lineRects 算出的行：划线范围在这一行的左右端 minX、maxX，基线 base，字号 fs。
  // 颜色、线型、线宽由当前配色方案按 type 和 level 决定（DraLineStyle.typeStyle）：实线和虚线用 line，波浪线用 path；
  // type 没有或未知时按 claim 画；level 为 3 的重点句用方案里 top 的颜色，线型和线宽仍按 type。
  // 尺寸全部按这一行的字号算。stroke-dasharray 和 path 的坐标都写无单位的数，
  // 即 svg 用户单位，和 text 的 x、y、font-size 在同一个坐标系里。
  // 读不到字号（0 或 NaN）时没法算尺寸，这一行不画；否则 0 半波长会让波浪线的段数变成无穷大。
  function addMark(parent, l, type, level) {
    if (!LS) return;
    const fs = l.fs;
    if (!Number.isFinite(fs) || !(fs > 0) || !(l.maxX > l.minX)) return;
    const st = LS.typeStyle(lineScheme, type, level);
    const geo = LS.GEOMETRY;
    const y = l.base + fs * geo.keyLineDrop;
    if (st.line === 'wavy') {
      const path = strokeEl('path', fs * st.width, st);
      path.setAttribute('d', LS.wavyPath(l.minX, l.maxX, y + fs * geo.wavyDrop, fs * geo.wavyAmp, fs * geo.wavyWave));
      parent.appendChild(path);
      return;
    }
    const line = strokeEl('line', fs * st.width, st);
    line.setAttribute('x1', fmt(l.minX));
    line.setAttribute('y1', fmt(y));
    line.setAttribute('x2', fmt(l.maxX));
    line.setAttribute('y2', fmt(y));
    if (st.line === 'dashed') line.setAttribute('stroke-dasharray', `${fmt(fs * geo.dash)} ${fmt(fs * geo.dashGap)}`);
    parent.appendChild(line);
  }

  function removeLayers(svg) {
    for (const g of svg.querySelectorAll(':scope > g.dra-layer')) g.remove();
  }

  function hasLayers(svg) {
    return svg.querySelector(':scope > g.dra-layer') !== null;
  }

  // 一个段落在一页上的所有字，按 y 分行，每行算出矩形。
  function lineRects(glyphs) {
    const lines = [];
    let cur = null;
    let lastY = null;
    for (const g of glyphs) {
      if (cur === null || Math.abs(g.y - lastY) > LINE_TOLERANCE) {
        cur = { minX: g.x, maxX: g.x + g.w, top: g.t, h: g.h, base: g.y, fs: g.fs };
        lines.push(cur);
      } else {
        cur.minX = Math.min(cur.minX, g.x);
        cur.maxX = Math.max(cur.maxX, g.x + g.w);
        cur.top = Math.min(cur.top, g.t);
        cur.h = Math.max(cur.h, g.h);
        cur.base = Math.max(cur.base, g.y);
        cur.fs = Math.max(cur.fs, g.fs);
      }
      lastY = g.y;
    }
    return lines;
  }

  // 只看 skippable。模型偶尔给出 filler 加 skippable 为 false，这时按不可跳过处理，
  // 和侧边栏的判断保持一致（skippable 缺失时，校验阶段已经按不可跳过补成 false）。
  function isSkip(range) {
    return range.skippable === true;
  }

  // 在按 offset 升序排好的 glyphs 里取 s <= o < e 的字：二分找到第一个 o >= s 的位置，再往后取。
  function glyphsIn(glyphs, s, e) {
    let lo = 0;
    let hi = glyphs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (glyphs[mid].o < s) lo = mid + 1;
      else hi = mid;
    }
    const out = [];
    for (let i = lo; i < glyphs.length && glyphs[i].o < e; i++) out.push(glyphs[i]);
    return out;
  }

  function isSpan(span) {
    return Array.isArray(span) && span.length >= 2 && Number.isFinite(span[0]) && Number.isFinite(span[1]);
  }

  // 结果里每个段落在当前划线比例下要画的 spans：{ 段落id: spans }。没有 mark-select.js 时一句都不画。
  function selectedFor(result) {
    if (!MS) return {};
    const hit = selectedCache.get(result);
    if (hit && hit.ratio === markRatio) return hit.selected;
    const selected = MS.selectSpans(result, markRatio);
    selectedCache.set(result, { ratio: markRatio, selected });
    return selected;
  }

  // 在 svg 上画高亮：底色层是第一个元素（style 之后，位于文字下面），遮罩层追加为最后一个元素。
  // 每次都先删掉旧的 g.dra-layer 再重画，即使这一页没有任何高亮也会放两个空层，
  // 这样可以靠层是否存在判断 svg 有没有被页面重新渲染掉。
  function drawLayers(svg, result, bg) {
    removeLayers(svg);
    const under = makeG('dra-layer dra-under');
    const over = makeG('dra-layer dra-over');

    const glyphs = [];
    for (const t of svg.querySelectorAll('text[offset]')) {
      const o = parseInt(t.getAttribute('offset'), 10);
      if (!Number.isFinite(o)) continue;
      const y = num(t, 'y', 0);
      const h = num(t, 'height', 0);
      const fsMatch = /font-size:\s*([\d.]+)px/.exec(t.getAttribute('style') || '');
      glyphs.push({
        o,
        x: num(t, 'x', 0),
        y,
        w: num(t, 'width', 0),
        t: t.hasAttribute('top') ? num(t, 'top', y - h * 0.85) : y - h * 0.85,
        h,
        fs: fsMatch ? parseFloat(fsMatch[1]) : h,
      });
    }
    glyphs.sort((a, b) => a.o - b.o);

    // 候选划线句先按比例选出要画的，再按段落画
    const selected = result ? selectedFor(result) : {};
    const ranges = Object.entries(result || {})
      .filter(([, r]) => r && Number.isFinite(r.start) && Number.isFinite(r.end))
      .map(([id, r]) => ({ id, range: r }))
      .sort((a, b) => a.range.start - b.range.start);

    for (const { id, range } of ranges) {
      if (isSkip(range)) {
        // 可跳过的段落：遮罩变淡，左侧加灰色竖条，不画下划线
        const group = glyphsIn(glyphs, range.start, range.end);
        if (group.length === 0) continue;
        const lines = lineRects(group);
        const minX = Math.min(...lines.map((l) => l.minX));
        const top = lines[0].top;
        const bottom = lines[lines.length - 1].top + lines[lines.length - 1].h;
        // 遮罩用页面背景色，文字像是淡进背景里，不会出现白色方块
        const veil = { rgb: bg, opacity: HIGHLIGHT.veilOpacity };
        for (const l of lines) addRect(over, l.minX, l.top, l.maxX - l.minX, l.h, veil);
        addRect(under, minX - HIGHLIGHT.barOffset, top, HIGHLIGHT.barWidth, bottom - top, HIGHLIGHT.skipBar);
      } else if (Array.isArray(selected[id])) {
        // 其他段落：只给选出来的关键句画下划线，span 是 [start, end, type, level]，线型由 type 决定，
        // 重点句（level 为 3）换颜色。
        // 每个 span 单独取字、单独分行，同一行上不相邻的两句不会被连成一条线。
        // 没有 spans 字段的旧结果不画线。
        for (const span of selected[id]) {
          if (!isSpan(span)) continue;
          const group = glyphsIn(glyphs, span[0], span[1]);
          if (group.length === 0) continue;
          for (const l of lineRects(group)) addMark(over, l, span[2], span[3]);
        }
      }
    }
    over.setAttribute('data-bg', bg);
    over.setAttribute('data-scheme', lineScheme || '');
    over.setAttribute('data-ratio', String(markRatio));

    const styleEl = svg.querySelector(':scope > style');
    if (styleEl) styleEl.after(under);
    else svg.insertBefore(under, svg.firstChild);
    svg.appendChild(over);
  }

  // 页面背景色，形如 '167,200,160'。从页块往上找第一个不透明的背景色，找不到按白色处理。
  function pageBackground(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const m = /rgba?\(([^)]+)\)/.exec(getComputedStyle(n).backgroundColor || '');
      if (!m) continue;
      const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      const alpha = parts.length > 3 ? parts[3] : 1;
      if (parts.length >= 3 && alpha > 0.5) return parts.slice(0, 3).map(Math.round).join(',');
    }
    return '255,255,255';
  }

  function drawAll(book, blocks) {
    // 切换阅读主题后背景色会变，切换配色方案后线的样式会变，调整划线比例后画哪些句子会变，
    // 都记在遮罩层上，变了就重画。
    // 方案和比例要记在层上，不能只靠清空 drawn：init 里第一次 scan 早于设置读回来，那时画的是默认方案和默认比例。
    const bg = blocks.length ? pageBackground(blocks[0].el) : '255,255,255';
    for (const b of blocks) {
      const svg = b.el.querySelector('svg');
      if (!svg) continue;
      if (!highlightOn) {
        if (hasLayers(svg)) removeLayers(svg);
        continue;
      }
      const result = getResult(book.key, b.m[1]);
      if (result === undefined) continue; // 还在加载
      if (!result) {
        if (hasLayers(svg)) removeLayers(svg); // 结果被清除了
        continue;
      }
      const over = svg.querySelector(':scope > g.dra-over');
      const upToDate =
        drawn.has(svg) &&
        over &&
        over.getAttribute('data-bg') === bg &&
        over.getAttribute('data-scheme') === (lineScheme || '') &&
        over.getAttribute('data-ratio') === String(markRatio);
      if (upToDate) continue;
      drawLayers(svg, result, bg);
      drawn.add(svg);
    }
  }

  // ---------- 扫描 ----------

  // 幂等：重复调用不会重复上报，也不会重复绘制。
  function scan() {
    timer = null;
    if (!alive()) {
      // 扩展被重新加载或卸载后，旧的内容脚本还留在页面里，直接停掉
      if (observer) observer.disconnect();
      return;
    }
    try {
      const book = getBook();
      if (book.key !== sentBookKey) {
        // 换了一本书：页块 id 在不同书之间可能重复，必须重置
        sent = new Set();
        sentBookKey = book.key;
        lastVisibleKey = null;
        drawn = new WeakSet();
      }
      const blocks = pageBlocks();
      // 已经不在页面上的页块 id 从已发送集合里去掉：阅读器重新分页（改窗口宽度、字号）后页 id 全变，
      // 侧边栏会把旧版式的页删掉；之后版式变回去，旧 id 再出现时要重新上报一次，否则侧边栏里永远缺这些页。
      // 页块滑出又滑回窗口时也会重新上报，侧边栏按页 id 覆盖，内容一样，没有副作用。
      const present = new Set(blocks.map((b) => b.el.id));
      for (const id of sent) if (!present.has(id)) sent.delete(id);
      const fresh = [];
      for (const b of blocks) {
        if (sent.has(b.el.id)) continue;
        const page = extractPage(b.el);
        if (!page) continue; // 内容还没渲染，不记为已发送
        sent.add(b.el.id);
        fresh.push(page);
      }
      if (fresh.length) send({ type: MSG.PAGES, book, pages: fresh });
      reportPosition(book, blocks);
      drawAll(book, blocks);
    } catch (err) {
      console.warn('[dra] scan 出错', err);
    }
  }

  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(scan, DEBOUNCE_MS);
  }

  // 只由自己的高亮层，或 pace.js 的速度文字和阅读页图例（legend.js，两者都带 .dra-pace 类名）造成的 DOM 变动不需要重新扫描。
  function isOwnLayerNode(node) {
    return node.nodeType === 1 && node.classList && node.classList.contains('dra-layer');
  }
  function isPaceNode(node) {
    return node.nodeType === 1 && node.classList && node.classList.contains('dra-pace');
  }
  // 节点本身或它的某个祖先带 .dra-pace。
  function inPaceNode(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return Boolean(el && el.closest && el.closest('.dra-pace'));
  }
  function isOwnMutation(m) {
    // 属性变动：图例每次重新定位都会改它自己的 style，而下面的观察器正好在看 style，
    // 所以目标在 .dra-pace 里面（含自身）的属性变动要算自己的，否则每次滚动都会触发一次重新扫描
    if (m.type === 'attributes') return inPaceNode(m.target);
    if (m.type !== 'childList') return false;
    // pace.js 改写速度文字、图例重建内部元素时，变动发生在 .dra-pace 里面，变动的目标是它或它的后代
    if (inPaceNode(m.target)) return true;
    const nodes = [...m.addedNodes, ...m.removedNodes];
    return nodes.length > 0 && nodes.every((n) => isOwnLayerNode(n) || isPaceNode(n));
  }

  // ---------- 侧边栏请求 ----------

  function snapshot() {
    const blocks = pageBlocks();
    const pages = [];
    for (const b of blocks) {
      const page = extractPage(b.el);
      if (page) pages.push(page);
    }
    return { book: getBook(), pages, position: positionOf(blocks), staticPages: currentStaticPages(), bookInfo: currentBookInfo() };
  }

  function exportSample() {
    const book = getBook();
    const blocks = pageBlocks();
    const pagesHtml = [];
    const pages = [];
    for (const b of blocks) {
      const clone = b.el.cloneNode(true);
      for (const n of clone.querySelectorAll('.dra-layer')) n.remove(); // 样本里不要带自己画的高亮
      pagesHtml.push(clone.outerHTML);
      const page = extractPage(b.el);
      if (page) pages.push(page);
    }
    const pos = positionOf(blocks);
    const chapterId = pos.chapterId || (pages[0] && pages[0].chapterId) || 'unknown';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `dedao-sample-${chapterId.replace(/[^\w.-]/g, '_')}-${stamp}.json`;
    const data = { exportedAt: new Date().toISOString(), book, pagesHtml, pages };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return { ok: true, filename, pages: pages.length, bytes: blob.size };
  }

  function onMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return false;
    try {
      if (msg.type === MSG.PING) sendResponse({ ok: true });
      else if (msg.type === MSG.SNAPSHOT) sendResponse(snapshot());
      else if (msg.type === MSG.EXPORT) sendResponse(exportSample());
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
    return false; // 都是同步响应
  }

  // 把设置里和划线有关的三项（highlight 开关、lineScheme 配色方案、markRatio 划线比例）读进来，有变化时返回 true。
  // lineScheme 缺失或未知时按默认方案处理；markRatio 不是 (0, 1] 内的有限数时按默认比例 0.2 处理。
  function applySettings(s) {
    const on = !s || s.highlight !== false;
    const scheme = LS ? LS.resolveScheme(s && s.lineScheme) : null;
    const ratio = MS ? MS.resolveRatio(s && s.markRatio) : null;
    const changed = on !== highlightOn || scheme !== lineScheme || ratio !== markRatio;
    highlightOn = on;
    lineScheme = scheme;
    markRatio = ratio;
    return changed;
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    let dirty = false;
    for (const key of Object.keys(changes)) {
      if (key === SETTINGS_KEY) {
        if (applySettings(changes[key].newValue)) dirty = true;
      } else if (key.startsWith(RESULT_PREFIX)) {
        resultCache.set(key, changes[key].newValue || null);
        dirty = true;
      }
    }
    if (dirty) {
      drawn = new WeakSet(); // 结果、开关、配色方案或划线比例变化：清空已画记录，全部重画
      schedule();
    }
  }

  function init() {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);
    // 页码表：先挂监听，再向主环境的 static-pages.js 要一次。两个脚本加载的先后不定，
    // 这样不管谁先加载，都不会漏掉表。
    window.addEventListener('message', onWindowMessage);
    window.postMessage({ source: STATIC_PAGES_REQUEST }, location.origin);
    Promise.resolve(chrome.storage.local.get(SETTINGS_KEY))
      .then((obj) => {
        applySettings(obj && obj[SETTINGS_KEY]);
        schedule();
      })
      .catch(() => {});

    observer = new MutationObserver((mutations) => {
      if (mutations.every(isOwnMutation)) return;
      schedule();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'], // 翻页时 svg-wrapper 的 left 变化
    });
    scan();
  }

  init();
})();

// 阅读页上的划线图例（classic script，整个文件包在 IIFE 里）。
// 图例是四项文字（观点、方法、事实、重点），每项文字下面画一条线样，和正文里线画在字下面的样子一致；
// 线样取当前配色方案的颜色、不透明度和线型（line-style.js），"重点"用方案里 top 的颜色加实线，对应 3 级的重点句。
// 线样不占布局高度（绝对定位挂在文字下面），所以文字本身仍和进度文字竖直居中对齐。
// 位置：和阅读器左下角的"当前阅读至37%，目前阅读速度为…"同一行，右对齐。
// 阅读器的 DOM 结构没有在浏览器里验证过，所以不把图例插进进度文字的宿主或它的父元素靠 CSS 排版，
// 而是追加到 body 上，用 position:fixed 浮在进度文字所在行的右边。
//
// 本文件分两部分：
//   纯几何和纯数据（placeLegend、sampleGeometry、unionRect、rowRight）：不碰 DOM，可以在 node 里测试。
//   DOM 部分（update、remove）：创建、更新、移除那一个图例元素。
// 谁在什么时候调用 update、什么时候该显示（设置、宿主是否找到）由 pace.js 决定，本文件不读设置、不监听事件。
// 测试用 node:vm 读入本文件后取 globalThis.DraLegend，所以顶层不能引用 document、window 等。
//
// 图例元素带 dra-pace 类名：content.js 和 pace.js 的 MutationObserver 按这个类名忽略自己造成的变动。
// 不要去掉这个类名，否则图例每次重新定位都会触发一次完整扫描。
//
// LEGEND_ITEMS 前三项的类型 id 和名字是 src/lib/config.js 里 MARK_TYPES 的副本，改动时必须同步（测试里有对照）；
// 第四项"重点"带 level 3，类型取 claim（claim 在三套方案里都是实线），名字只在这里。
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ROOT_CLASS = 'dra-pace dra-legend'; // 带 dra-pace，见上面的说明
  const MARKER = '当前阅读至';
  const AREA_TOLERANCE_PX = 4; // 进度文字左边缘允许比页面区域左边缘靠左多少，仍算在页面区域里
  const MIN_FS_REF = 16; // 线样几何的参考字号下限，px
  const MIN_STROKE_PX = 1.2; // 线样的最小线宽，px
  const HIDDEN_LOG = '[dra] 图例和阅读速度放不下同一行，先不显示';

  const LEGEND_ITEMS = [
    { type: 'claim', name: '观点' },
    { type: 'method', name: '方法' },
    { type: 'fact', name: '事实' },
    { type: 'claim', name: '重点', level: 3 },
  ];

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  // 数值写进 svg 属性前保留两位小数。
  function fmt(n) {
    return String(Math.round(n * 100) / 100);
  }

  // ---------- 纯几何 ----------

  // 图例放在哪里。输入的矩形都是 { left, top, right, bottom }，单位 px，视口坐标。
  //   textRect：进度文字"当前阅读至"第一行的矩形，图例竖直居中对齐它。
  //   areaRect：页面区域（可见页块的并集），可以为 null。
  //   viewportWidth：视口宽度（不含滚动条）。
  //   legendWidth：图例自己的宽度。
  //   paceRight：这一行上进度文字加速度文字的右边缘；缺失时用 textRect.right。
  //   emPx：图例的字号，速度文字和图例之间至少留 1em。
  // 返回 { right, top, visible }：
  //   right 是 CSS 的 right 值（图例右边缘离视口右边缘多远），top 是图例竖直中心的 y。
  //   visible 为 false 表示放不下：图例左边缘靠到了速度文字的右边缘加 1em 以内，或者跑到了视口左边之外。
  // 水平方向左右对称：图例右边缘离页面区域右边缘的距离，等于进度文字左边缘离页面区域左边缘的距离。
  // 进度文字不在页面区域里（左边缘落在 [区域左 - 4px, 区域右) 之外）或者没有页面区域时，按视口对称。
  function placeLegend({ textRect, areaRect, viewportWidth, legendWidth, paceRight, emPx } = {}) {
    const bad = { right: 0, top: 0, visible: false };
    if (!textRect || ![textRect.left, textRect.top, textRect.right, textRect.bottom].every(isNum)) return bad;
    if (!isNum(viewportWidth) || !isNum(legendWidth) || !(legendWidth > 0)) return bad;

    const top = (textRect.top + textRect.bottom) / 2;
    const inArea =
      areaRect &&
      isNum(areaRect.left) &&
      isNum(areaRect.right) &&
      textRect.left >= areaRect.left - AREA_TOLERANCE_PX &&
      textRect.left < areaRect.right;
    const rightEdge = inArea ? areaRect.right - (textRect.left - areaRect.left) : viewportWidth - textRect.left;
    const left = rightEdge - legendWidth;
    const paceEnd = isNum(paceRight) ? paceRight : textRect.right;
    const gap = isNum(emPx) && emPx > 0 ? emPx : 0;
    const visible = left >= 0 && left >= paceEnd + gap;
    return { right: viewportWidth - rightEdge, top, visible };
  }

  // 一组矩形的并集。宽或高不是正数、坐标不是数字的矩形跳过；一个都没有时返回 null。
  function unionRect(rects) {
    let out = null;
    for (const r of rects || []) {
      if (!r || ![r.left, r.top, r.right, r.bottom].every(isNum)) continue;
      if (!(r.right - r.left > 0) || !(r.bottom - r.top > 0)) continue;
      if (!out) {
        out = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      } else {
        out.left = Math.min(out.left, r.left);
        out.top = Math.min(out.top, r.top);
        out.right = Math.max(out.right, r.right);
        out.bottom = Math.max(out.bottom, r.bottom);
      }
    }
    return out;
  }

  // 一组矩形里，竖直中心落在 row 的上下边缘之间（也就是和 row 在同一行）的那些，最右的右边缘。没有时返回 null。
  function rowRight(rects, row) {
    let out = null;
    for (const r of rects || []) {
      if (!r || ![r.left, r.top, r.right, r.bottom].every(isNum)) continue;
      if (!(r.right - r.left > 0)) continue;
      const mid = (r.top + r.bottom) / 2;
      if (mid < row.top || mid > row.bottom) continue;
      if (out === null || r.right > out) out = r.right;
    }
    return out;
  }

  // 一个线样的几何，单位 px。emPx 是图例的字号，geometry 是 DraLineStyle.GEOMETRY，style 是 DraLineStyle.typeStyle 的返回值，
  // chars 是这一项名字的字数（缺省 2）。
  // 尺寸按参考字号 fsRef = max(16, 图例字号 x 1.25) 计，线宽不小于 1.2px：图例字号很小时，
  // 按它算的波长和线宽太小，线样看不清。
  // 线样画在名字下面，宽度等于名字的宽度（中文每个字 1em），同时保证：波浪线至少有 2 个完整波形，虚线至少有 3 段，
  // 所以字号很小时会比名字宽一点，这时名字在线样上方居中。
  // 返回 { line, width, height, y, strokeWidth, dash, gap, amp, wave }：
  //   height 刚好装下线（波浪线算上振幅）再上下各留 1px，y 是线的中心（距离线样顶部），等于 height 的一半；
  //   dash、gap 只对虚线有意义，amp、wave 只对波浪线。
  function sampleGeometry(emPx, geometry, style, chars) {
    const fsRef = Math.max(MIN_FS_REF, emPx * 1.25);
    const n = isNum(chars) && chars > 0 ? chars : 2;
    const out = {
      line: style.line,
      width: emPx * n,
      height: 0,
      y: 0,
      strokeWidth: Math.max(MIN_STROKE_PX, style.width * fsRef),
      dash: geometry.dash * fsRef,
      gap: geometry.dashGap * fsRef,
      amp: geometry.wavyAmp * fsRef,
      wave: geometry.wavyWave * fsRef,
    };
    // 2 个完整波形要 4 段半波长，wavyPath 的段数是 round(总宽 / 半波长)，总宽取 2.2 个波长保证不少于 4 段。
    if (style.line === 'wavy') out.width = Math.max(out.width, out.wave * 2.2);
    // 3 段虚线：两个完整周期加一段实线。
    if (style.line === 'dashed') out.width = Math.max(out.width, 2 * (out.dash + out.gap) + out.dash);
    out.height = (style.line === 'wavy' ? 2 * out.amp : 0) + out.strokeWidth + 2;
    out.y = out.height / 2;
    return out;
  }

  // ---------- DOM ----------

  let root = null; // 图例元素；被阅读器冲掉后元素还在，下次 update 时重新追加
  let builtKey = ''; // 当前内部元素是按哪个方案和字号建的
  let applied = {}; // 已经写进 root.style 的值，没变就不再写
  let hiddenLogged = false;

  // 页面上别的样式（阅读器自己的 CSS）可能给 div、span、svg 加了边距、宽度之类，所以每个元素先 all:initial 再写自己的。
  // 各项之间 1.2em，留够空隙，免得相邻两项的下划线看起来连成一条。
  const ROOT_STYLE =
    'all:initial;position:fixed;z-index:2147483000;pointer-events:none;white-space:nowrap;display:flex;' +
    'align-items:center;gap:1.2em;line-height:normal;margin:0;padding:0;transform:translateY(-50%);visibility:hidden;';

  function setStyle(el, prop, value) {
    if (applied[prop] === value) return;
    applied[prop] = value;
    el.style.setProperty(prop, value);
  }

  function ensureRoot() {
    if (!root) {
      // 扩展重新加载前，旧脚本留下的图例不会再更新，这里新建时一并清掉
      for (const old of document.querySelectorAll('.dra-legend')) old.remove();
      root = document.createElement('div');
      root.className = ROOT_CLASS;
      root.setAttribute('aria-hidden', 'true');
      root.style.cssText = ROOT_STYLE;
      applied = {};
      builtKey = '';
    }
    if (!root.isConnected) document.body.appendChild(root);
    return root;
  }

  function sampleSvg(ls, g, st) {
    const w = fmt(g.width);
    const h = fmt(g.height);
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', w);
    svg.setAttribute('height', h);
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    // 同时写行内样式：阅读器可能有 svg { width: 100% } 之类的全局规则。
    // 绝对定位，中心对齐名字那一行的底边、水平居中，不占布局高度。
    svg.style.cssText =
      'all:initial;display:block;position:absolute;left:50%;top:100%;transform:translate(-50%,-50%);' +
      `overflow:visible;width:${w}px;height:${h}px;`;
    const shape = document.createElementNS(SVG_NS, g.line === 'wavy' ? 'path' : 'line');
    shape.setAttribute('fill', 'none');
    shape.setAttribute('stroke', `rgb(${st.rgb})`);
    shape.setAttribute('stroke-opacity', String(st.opacity));
    shape.setAttribute('stroke-width', fmt(g.strokeWidth));
    if (g.line === 'wavy') {
      shape.setAttribute('d', ls.wavyPath(0, g.width, g.y, g.amp, g.wave));
    } else {
      shape.setAttribute('x1', '0');
      shape.setAttribute('y1', fmt(g.y));
      shape.setAttribute('x2', w);
      shape.setAttribute('y2', fmt(g.y));
      if (g.line === 'dashed') shape.setAttribute('stroke-dasharray', `${fmt(g.dash)} ${fmt(g.gap)}`);
    }
    svg.appendChild(shape);
    return svg;
  }

  // 按方案和字号重建各项。每项是名字加挂在它下面的线样；
  // 项的最小宽度取线样宽度，字号很小、线样比名字宽时，布局宽度按线样算，名字居中。
  function build(el, ls, scheme, emPx) {
    const items = LEGEND_ITEMS.map(({ type, name, level }) => {
      const st = ls.typeStyle(scheme, type, level);
      const g = sampleGeometry(emPx, ls.GEOMETRY, st, Array.from(name).length);
      const item = document.createElement('span');
      item.style.cssText =
        'all:initial;position:relative;display:block;white-space:nowrap;text-align:center;' +
        `font:inherit;color:inherit;min-width:${fmt(g.width)}px;`;
      item.textContent = name;
      item.appendChild(sampleSvg(ls, g, st));
      return item;
    });
    el.replaceChildren(...items);
  }

  // 进度文字所在的文本节点：宿主里含"当前阅读至"、且不在我们自己的元素里的第一个。
  function findMarkerNode(host) {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue.includes(MARKER)) continue;
      const p = n.parentElement;
      if (p && p.closest && p.closest('.dra-pace')) continue;
      return n;
    }
    return null;
  }

  function plainRect(r) {
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }

  function firstRect(list) {
    for (const r of list) if (r.height > 0 && r.right >= r.left) return plainRect(r);
    return null;
  }

  // 进度文字第一行的矩形，以及这一行上进度文字加速度文字的右边缘。找不到返回 null。
  // 矩形取"当前阅读至"这几个字（比整个文本节点准：节点里前面可能还有别的字）；取不到时退回宿主的第一个矩形。
  // 右边缘：这个文本节点在这一行上的右端，和速度文字 span 在这一行上的右端，取较大的；
  // 都没有时用进度文字矩形自己的右边缘。
  function locate(host, paceSpan) {
    const node = findMarkerNode(host);
    let textRect = null;
    let nodeRects = [];
    if (node) {
      const start = node.nodeValue.indexOf(MARKER);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + MARKER.length);
      textRect = firstRect(range.getClientRects());
      range.setEnd(node, node.nodeValue.length);
      nodeRects = [...range.getClientRects()].map(plainRect);
    }
    if (!textRect) textRect = firstRect(host.getClientRects());
    if (!textRect) return null;
    const spanRects = paceSpan ? [...paceSpan.getClientRects()].map(plainRect) : [];
    const ends = [rowRight(nodeRects, textRect), rowRight(spanRects, textRect), textRect.right].filter(isNum);
    return { textRect, paceRight: Math.max(...ends) };
  }

  function areaOf(pageIds) {
    const rects = [];
    for (const id of pageIds || []) {
      const el = typeof id === 'string' ? document.getElementById(id) : null;
      if (el) rects.push(plainRect(el.getBoundingClientRect()));
    }
    return unionRect(rects);
  }

  // 显示或更新图例，必要时先创建并追加到 body。幂等，没变的样式不再写。
  //   host：进度文字的宿主元素（pace.js 找到的）。
  //   paceSpan：速度文字的 span，可以没有。
  //   pageIds：当前可见的页块 id，用来取页面区域。
  //   scheme：配色方案 id，未知时按默认方案。
  function update({ host, paceSpan, pageIds, scheme } = {}) {
    const ls = globalThis.DraLineStyle;
    if (!ls || !host || !host.isConnected) {
      remove();
      return;
    }
    const el = ensureRoot();
    const cs = getComputedStyle(host);
    const emPx = parseFloat(cs.fontSize);
    if (!(emPx > 0)) {
      setStyle(el, 'visibility', 'hidden');
      return;
    }
    // 字体、字号、颜色取宿主的，这样图例和进度文字看起来是同一行字
    setStyle(el, 'font-family', cs.fontFamily);
    setStyle(el, 'font-size', `${emPx}px`);
    setStyle(el, 'font-weight', cs.fontWeight);
    setStyle(el, 'color', cs.color);
    const schemeId = ls.resolveScheme(scheme);
    const key = `${schemeId}|${emPx}`;
    if (key !== builtKey) {
      build(el, ls, schemeId, emPx);
      builtKey = key;
    }

    const loc = locate(host, paceSpan);
    if (!loc) {
      setStyle(el, 'visibility', 'hidden');
      return;
    }
    const placed = placeLegend({
      textRect: loc.textRect,
      areaRect: areaOf(pageIds),
      viewportWidth: document.documentElement.clientWidth || window.innerWidth,
      legendWidth: el.getBoundingClientRect().width,
      paceRight: loc.paceRight,
      emPx,
    });
    setStyle(el, 'top', `${Math.round(placed.top * 100) / 100}px`);
    setStyle(el, 'right', `${Math.round(placed.right * 100) / 100}px`);
    setStyle(el, 'visibility', placed.visible ? 'visible' : 'hidden');
    if (placed.visible) {
      hiddenLogged = false;
    } else if (!hiddenLogged) {
      hiddenLogged = true;
      console.info(HIDDEN_LOG);
    }
  }

  function remove() {
    if (root && root.parentNode) root.remove();
  }

  globalThis.DraLegend = { LEGEND_ITEMS, placeLegend, sampleGeometry, unionRect, rowRight, update, remove };
})();

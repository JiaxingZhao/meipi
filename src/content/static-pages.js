// 读阅读器全书页码表的脚本（classic script，整个文件包在 IIFE 里，不在全局放任何东西）。
//
// 它跑在页面主环境（manifest 里 world 为 MAIN），不是插件平常用的隔离环境：
// 阅读器是 Vue 2 做的，元素上的 __vue__ 只有主环境读得到，隔离环境里读出来是 undefined。
// 只读不写：不改页面、不发请求、不碰 DOM 的内容，只读阅读器 Reader 组件 store 上的 staticPages
// （阅读器自己打开书时就拿到的全书页码表，页脚"212 / 353"的页码就是它）。
// 阅读器改版、读不到时什么也不发，侧边栏那边就不显示页码。
//
// 表里每一项是 { cid, pageNum, startOffset, endOffset }：章节 id、全书页码、章内偏移的起止。
// 这里只把表复制成只含这四个字段的普通对象，不做校验（校验在侧边栏），
// 然后用 window.postMessage 交给同一页面里的内容脚本 content.js，由它转给侧边栏。
//
// 页面里别的脚本也能收到这条消息，也能发同样的消息，所以消息里不放任何敏感内容；
// 接收方（content.js、侧边栏）会再校验。
(function () {
  'use strict';

  // 发出的消息：{ source: 'dra-static-pages', href, pages }。
  // 收到 { source: 'dra-static-pages-request' } 时重发一次。
  // 这两个名字和 content.js 里的副本必须一致，测试里有对照。
  const SOURCE = 'dra-static-pages';
  const REQUEST_SOURCE = 'dra-static-pages-request';
  const CHECK_MS = 2000; // 检查表有没有变化的间隔
  const MAX_DEPTH = 10; // 沿 Vue 实例的 $parent 往上最多找这么多层
  const ANCHORS = ['.iget-reader-book', '.iget-reader-footer-pages']; // 从这两个元素开始找 Vue 实例

  let lastSignature = null; // 上一次发出去的表的签名

  // 从元素往上找第一个带 __vue__ 的元素，返回它的 Vue 实例，找不到返回 null。
  function vueOf(el) {
    for (let n = el; n; n = n.parentElement) {
      if (n.__vue__) return n.__vue__;
    }
    return null;
  }

  // 找阅读器的页码表：从锚点元素找到 Vue 实例，再沿 $parent 往上，第一个 store.staticPages 是数组的就是。
  // 找不到或出错返回 null。
  function findTable() {
    try {
      for (const selector of ANCHORS) {
        let vm = vueOf(document.querySelector(selector));
        for (let depth = 0; vm && depth < MAX_DEPTH; depth++) {
          if (vm.store && Array.isArray(vm.store.staticPages)) return vm.store.staticPages;
          vm = vm.$parent;
        }
      }
    } catch (err) {
      // 读不到就当没有表
    }
    return null;
  }

  // 复制成只含四个字段的普通对象数组，不做校验。
  function copyTable(table) {
    const out = [];
    for (const it of table) {
      if (!it || typeof it !== 'object') continue;
      out.push({ cid: it.cid, pageNum: it.pageNum, startOffset: it.startOffset, endOffset: it.endOffset });
    }
    return out;
  }

  // 表的签名：地址、项数、第一项的章节和页码、最后一项的页码和章内结束偏移。变了才需要重发。
  function signatureOf(pages) {
    const first = pages[0];
    const last = pages[pages.length - 1];
    return [location.href, pages.length, first.cid, first.pageNum, last.pageNum, last.endOffset].join('|');
  }

  // 读表并发出去。force 为 true 时不看签名（收到请求时用）。表为空或找不到时什么也不发。
  function publish(force) {
    try {
      const table = findTable();
      if (!table) return;
      const pages = copyTable(table);
      if (pages.length === 0) return; // 空表没有信息，可能是还没加载完
      const signature = signatureOf(pages);
      if (!force && signature === lastSignature) return;
      lastSignature = signature;
      window.postMessage({ source: SOURCE, href: location.href, pages }, location.origin);
    } catch (err) {
      // 出错就这次不发，下次检查再试
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data && data.source === REQUEST_SOURCE) publish(true);
  });

  publish(false);
  setInterval(() => publish(false), CHECK_MS);
})();

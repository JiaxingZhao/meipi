// 读阅读器全书页码表的脚本（classic script，整个文件包在 IIFE 里，不在全局放任何东西）。
//
// 它跑在页面主环境（manifest 里 world 为 MAIN），不是插件平常用的隔离环境：
// 阅读器是 Vue 2 做的，元素上的 __vue__ 只有主环境读得到，隔离环境里读出来是 undefined。
// 只读不写：不改页面、不发请求、不碰 DOM 的内容，只读阅读器 Reader 组件 store 上的两样东西：
//   staticPages：阅读器自己打开书时就拿到的全书页码表，页脚"212 / 353"的页码就是它；
//   bookDetail：这本书的公开信息，只取书名 title、作者 bookAuthor、得到的分类 classifyName、简介 bookIntro 四个字段
//   （侧边栏第一次打开一本书时用它判断适不适合逐段分析）。
// 阅读器改版、读不到时什么也不发，侧边栏那边就不显示页码，判断时只用书名和正文。
//
// 页码表里每一项是 { cid, pageNum, startOffset, endOffset }：章节 id、全书页码、章内偏移的起止。
// 这里只把表复制成只含这四个字段的普通对象，不做校验（校验在侧边栏），
// 然后用 window.postMessage 交给同一页面里的内容脚本 content.js，由它转给侧边栏。
// 书籍信息同样复制成 { title, author, category, intro } 四个字符串（简介只取前 500 个字符）后发出。
//
// 页面里别的脚本也能收到这些消息，也能发同样的消息，所以消息里不放任何敏感内容；
// 接收方（content.js、侧边栏）会再校验。
(function () {
  'use strict';

  // 发出的消息：{ source: 'dra-static-pages', href, pages }，书籍信息是 { source: 'dra-book-info', href, info }。
  // 收到 { source: 'dra-static-pages-request' } 时两样都重发一次。
  // 这三个名字和 content.js 里的副本必须一致，测试里有对照。
  const SOURCE = 'dra-static-pages';
  const REQUEST_SOURCE = 'dra-static-pages-request';
  const INFO_SOURCE = 'dra-book-info';
  const INTRO_MAX = 500; // 简介最多取这么多个字符
  const CHECK_MS = 2000; // 检查表有没有变化的间隔
  const MAX_DEPTH = 10; // 沿 Vue 实例的 $parent 往上最多找这么多层
  const ANCHORS = ['.iget-reader-book', '.iget-reader-footer-pages']; // 从这两个元素开始找 Vue 实例

  let lastSignature = null; // 上一次发出去的表的签名
  let lastInfoSignature = null; // 上一次发出去的书籍信息的签名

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

  // 找这本书的公开信息：查找方式和 findTable 一样，第一个 store.bookDetail 是对象的就是。
  // 找不到或出错返回 null。
  function findBookDetail() {
    try {
      for (const selector of ANCHORS) {
        let vm = vueOf(document.querySelector(selector));
        for (let depth = 0; vm && depth < MAX_DEPTH; depth++) {
          const detail = vm.store && vm.store.bookDetail;
          if (detail && typeof detail === 'object') return detail;
          vm = vm.$parent;
        }
      }
    } catch (err) {
      // 读不到就当没有书籍信息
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

  // 字符串字段：不是字符串的当空串，去掉首尾空白，最多取 max 个字符（按字符数，不把代理对截成两半）。
  function textOf(value, max) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    return (max ? Array.from(text).slice(0, max).join('') : text).trim();
  }

  // 只取书名、作者、得到的分类、简介这四项，不取 authorInfo、publishTime 和别的字段。
  // 四项都是空串时返回 null（没有信息可发）。
  function copyInfo(detail) {
    const info = {
      title: textOf(detail.title),
      author: textOf(detail.bookAuthor),
      category: textOf(detail.classifyName),
      intro: textOf(detail.bookIntro, INTRO_MAX),
    };
    return info.title || info.author || info.category || info.intro ? info : null;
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

  // 书籍信息的签名：地址、书名、作者、分类、简介的长度。变了才需要重发。
  function infoSignatureOf(info) {
    return [location.href, info.title, info.author, info.category, info.intro.length].join('|');
  }

  // 读书籍信息并发出去。force 为 true 时不看签名（收到请求时用）。找不到或四项都为空时什么也不发。
  function publishInfo(force) {
    try {
      const detail = findBookDetail();
      if (!detail) return;
      const info = copyInfo(detail);
      if (!info) return;
      const signature = infoSignatureOf(info);
      if (!force && signature === lastInfoSignature) return;
      lastInfoSignature = signature;
      window.postMessage({ source: INFO_SOURCE, href: location.href, info }, location.origin);
    } catch (err) {
      // 出错就这次不发，下次检查再试
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data && data.source === REQUEST_SOURCE) {
      publish(true);
      publishInfo(true);
    }
  });

  function check() {
    publish(false);
    publishInfo(false);
  }

  check();
  setInterval(check, CHECK_MS);
})();

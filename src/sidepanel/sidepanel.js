// 侧边栏：界面 + 调度。
// 内容脚本通过消息上报页数据，这里按章节在内存里保存、分段，再交给 analyzer 调用 DeepSeek。
// 分析结果写进 chrome.storage.local，内容脚本自己读取并画高亮，两边不互相发消息。
// 所有来自书里的文字都用 textContent 渲染，不使用 innerHTML。

import { MSG, SETTINGS_KEY, DEFAULT_SETTINGS, LABELS, MARK_TYPES, MARK_TYPE_IDS, MODEL_OPTIONS } from '../lib/config.js';
import { segmentChapter } from '../lib/segment.js';
import { createAnalyzer, selectCandidates, emptySession, keySentences, summarizeResults } from '../lib/analyzer.js';
import { chatJson, testConnection } from '../lib/deepseek.js';

// 划线配色方案：src/content/line-style.js 是 classic script，由 sidepanel.html 在本脚本之前加载，挂在 globalThis 上。
const LS = globalThis.DraLineStyle;

const ANALYZE_DEBOUNCE_MS = 500;
const RENDER_DEBOUNCE_MS = 60;

// 非高峰时段价格，美元 / 每百万 token。高峰时段翻倍，这里只做粗略估算。
const PRICE = { miss: 0.15, hit: 0.003, out: 0.6 };

const state = {
  tab: { id: null, url: '' },
  book: null,
  contentOk: null, // true：内容脚本有响应；false：没有；null：还不知道
  hint: '',
  pages: new Map(), // chapterId -> Map(pageId -> Page)
  versions: new Map(), // chapterId -> 页数据版本号，用来判断分段缓存是否过期
  segCache: new Map(), // chapterId -> { version, result }
  position: { chapterId: null, visiblePageIds: [] },
  lastChapter: null, // 最近一次上报页所属的章节
  settings: { ...DEFAULT_SETTINGS },
  analyzers: new Map(), // bookKey -> analyzer
  analyzeTimers: new Map(), // chapterId -> 防抖定时器
  errors: new Map(), // chapterId -> 最近一次分析的错误信息
  loadingSessions: new Set(),
  ui: {
    tab: 'paragraphs',
    onlyCurrent: false,
    scrollToVisible: false,
    checklistBusy: false,
    checklistError: '',
    exportMsg: '',
    exportErr: false,
  },
};

// ---------- 小工具 ----------

const $ = (id) => document.getElementById(id);

// 创建元素。props 里：class、text、on* 事件、value/checked/disabled 等属性、其余按 attribute 设置。
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'bg') el.style.background = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'open') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  const append = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(append);
    else el.append(c);
  };
  children.forEach(append);
  return el;
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch (e) {
    return String(ts);
  }
}

function isDedao(url) {
  return /^https:\/\/([^/]+\.)?dedao\.cn\//.test(url || '');
}

function hasKey() {
  return Boolean(state.settings.apiKey && state.settings.apiKey.trim());
}

function currentChapter() {
  return state.position.chapterId || state.lastChapter || null;
}

// ---------- 存储与 analyzer ----------

const storage = {
  async get(key) {
    const obj = await chrome.storage.local.get(key);
    return obj[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
  async remove(key) {
    await chrome.storage.local.remove(key);
  },
};

// analyzer 用的 client：模型、地址、key、temperature 每次请求时从当前设置里取。
function client(req) {
  const s = state.settings;
  return chatJson({
    baseUrl: s.baseUrl,
    apiKey: s.apiKey,
    model: s.model,
    temperature: Number(s.temperature),
    ...req,
  });
}

function analyzerFor(book) {
  let a = state.analyzers.get(book.key);
  if (!a) {
    a = createAnalyzer({
      bookKey: book.key,
      bookTitle: book.title,
      client,
      storage,
      getSettings: () => state.settings,
      onChange: () => scheduleRender(),
    });
    state.analyzers.set(book.key, a);
  }
  return a;
}

function currentAnalyzer() {
  return state.book ? analyzerFor(state.book) : null;
}

async function loadSettings() {
  const stored = await storage.get(SETTINGS_KEY);
  state.settings = { ...DEFAULT_SETTINGS, ...(stored && typeof stored === 'object' ? stored : {}) };
}

async function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  await storage.set(SETTINGS_KEY, state.settings);
}

// ---------- 页数据与分段 ----------

function resetBookData() {
  state.pages = new Map();
  state.versions = new Map();
  state.segCache = new Map();
  state.position = { chapterId: null, visiblePageIds: [] };
  state.lastChapter = null;
  state.errors = new Map();
  state.loadingSessions = new Set();
  for (const t of state.analyzeTimers.values()) clearTimeout(t);
  state.analyzeTimers = new Map();
}

// 内容脚本上报的 book 与当前不同（翻到别的书）时，丢弃旧书的页数据。
function applyBook(book) {
  if (!book || !book.key) return;
  if (!state.book || state.book.key !== book.key) resetBookData();
  state.book = book;
}

function mergePages(pages) {
  const touched = new Set();
  for (const p of pages || []) {
    if (!p || !p.chapterId || !p.pageId) continue;
    let m = state.pages.get(p.chapterId);
    if (!m) {
      m = new Map();
      state.pages.set(p.chapterId, m);
    }
    m.set(p.pageId, p);
    touched.add(p.chapterId);
    state.lastChapter = p.chapterId;
  }
  for (const ch of touched) state.versions.set(ch, (state.versions.get(ch) || 0) + 1);
  return touched;
}

function segmentOf(chapterId) {
  const pages = state.pages.get(chapterId);
  if (!pages || pages.size === 0) return null;
  const version = state.versions.get(chapterId) || 0;
  const cached = state.segCache.get(chapterId);
  if (cached && cached.version === version) return cached.result;
  const result = segmentChapter([...pages.values()]);
  state.segCache.set(chapterId, { version, result });
  return result;
}

// ---------- 调度 ----------

function canAuto() {
  return Boolean(state.book && state.settings.autoAnalyze && hasKey());
}

async function runAnalyze(chapterId, includeTrailing) {
  const book = state.book;
  if (!book) return null;
  const seg = segmentOf(chapterId);
  if (!seg) return null;
  const analyzer = analyzerFor(book);
  const summary = await analyzer.analyzePending(chapterId, seg.paragraphs, { includeTrailing });
  if (summary.error) state.errors.set(chapterId, summary.error);
  else state.errors.delete(chapterId);
  scheduleRender();
  return summary;
}

function scheduleAnalyze(chapterIds) {
  if (!canAuto()) return;
  for (const ch of chapterIds) {
    clearTimeout(state.analyzeTimers.get(ch));
    state.analyzeTimers.set(
      ch,
      setTimeout(() => {
        state.analyzeTimers.delete(ch);
        runAnalyze(ch, false).catch((err) => console.error('[dra] 自动分析出错', err));
      }, ANALYZE_DEBOUNCE_MS),
    );
  }
}

function setPosition(pos) {
  const prev = currentChapter();
  const prevKey = state.position.visiblePageIds.join('|');
  state.position = { chapterId: pos.chapterId || null, visiblePageIds: pos.visiblePageIds || [] };
  if (state.position.visiblePageIds.join('|') !== prevKey) state.ui.scrollToVisible = true;
  const now = currentChapter();
  // 切换到新章节时，把上一章最后一段也分析掉
  if (prev && now && prev !== now && canAuto()) {
    runAnalyze(prev, true).catch((err) => console.error('[dra] 章节切换时分析出错', err));
  }
}

async function requestSnapshot() {
  if (state.tab.id == null) {
    state.contentOk = false;
    state.hint = '请打开得到电子书阅读页';
    return;
  }
  try {
    const snap = await chrome.tabs.sendMessage(state.tab.id, { type: MSG.SNAPSHOT });
    if (!snap || !snap.book) throw new Error('内容脚本没有返回数据');
    state.contentOk = true;
    state.hint = '';
    applyBook(snap.book);
    // 先设位置再合并页：setPosition 比较的是"上一次所在章节"，合并页会改写 lastChapter
    if (snap.position && snap.position.chapterId) setPosition(snap.position);
    const touched = mergePages(snap.pages);
    scheduleAnalyze(touched);
  } catch (err) {
    // 拿不到快照：标签页换成了别的站点，或内容脚本没有加载。丢掉旧页面的数据，免得界面上还显示上一本书。
    state.book = null;
    resetBookData();
    state.contentOk = false;
    state.hint = isDedao(state.tab.url)
      ? '请刷新阅读页（插件装好之前打开的页面没有加载插件脚本）'
      : '请打开得到电子书阅读页';
  }
}

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const id = tab ? tab.id : null;
  if (id !== state.tab.id) {
    state.book = null;
    resetBookData();
  }
  state.tab = { id, url: (tab && tab.url) || '' };
  await requestSnapshot();
  scheduleRender();
}

function onRuntimeMessage(msg, sender) {
  if (!msg || !sender || !sender.tab || sender.tab.id !== state.tab.id) return;
  if (msg.type === MSG.PAGES) {
    state.contentOk = true;
    state.hint = '';
    applyBook(msg.book);
    const touched = mergePages(msg.pages);
    scheduleAnalyze(touched);
    scheduleRender();
  } else if (msg.type === MSG.POSITION) {
    applyBook(msg.book);
    setPosition({ chapterId: msg.chapterId, visiblePageIds: msg.visiblePageIds });
    scheduleRender();
  }
}

// ---------- 渲染 ----------

let renderTimer = null;
function scheduleRender() {
  if (renderTimer !== null) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, RENDER_DEBOUNCE_MS);
}

// 当前章节的 session 还没载入内存时，异步载入一次，载入后重新渲染。
function ensureSession(chapterId) {
  const analyzer = currentAnalyzer();
  if (!analyzer || !chapterId || analyzer.peek(chapterId)) return;
  const key = `${analyzer.bookKey}:${chapterId}`;
  if (state.loadingSessions.has(key)) return;
  state.loadingSessions.add(key);
  analyzer
    .getSession(chapterId)
    .catch((err) => console.error('[dra] 读取会话失败', err))
    .finally(() => {
      state.loadingSessions.delete(key);
      scheduleRender();
    });
}

function viewSession(chapterId) {
  const analyzer = currentAnalyzer();
  const session = analyzer && chapterId ? analyzer.peek(chapterId) : null;
  return session || emptySession({ bookKey: state.book ? state.book.key : '', chapterId, bookTitle: '' });
}

function render() {
  const ch = currentChapter();
  ensureSession(ch);
  renderHeader(ch);
  renderTabs();
  renderPanel(false);
}

function renderHeader(ch) {
  const analyzer = currentAnalyzer();
  const seg = ch ? segmentOf(ch) : null;
  const session = viewSession(ch);
  const running = Boolean(analyzer && ch && analyzer.isRunning(ch));

  $('book-title').textContent = state.book ? state.book.title || state.book.key : '未检测到阅读页';
  $('chapter').textContent = ch ? `章节：${ch}` : '';

  const pageCount = ch && state.pages.get(ch) ? state.pages.get(ch).size : 0;
  const analyzed = seg ? seg.paragraphs.filter((p) => p.kind === 'text' && session.results[p.id]).length : 0;
  const pending = seg ? selectCandidates(session, seg.paragraphs, { includeTrailing: false }).length : 0;
  $('status').textContent = `已加载 ${pageCount} 页 · 已分析 ${analyzed} 段 · 待分析 ${pending} 段 · ${running ? '分析中' : '空闲'}`;

  const notes = [];
  if (state.contentOk === false && state.hint) notes.push(state.hint);
  else if (state.contentOk && pageCount === 0) notes.push('还没有读到正文页块，请打开电子书阅读页并翻页。');
  if (!hasKey()) notes.push('请先在设置里填 API key（分段预览不需要 key，调试 tab 里可以直接看）。');
  if (ch && state.errors.get(ch)) notes.push(`分析出错：${state.errors.get(ch)}`);
  if (state.ui.checklistError) notes.push(`生成清单失败：${state.ui.checklistError}`);
  const notice = $('notice');
  notice.hidden = notes.length === 0;
  notice.replaceChildren(...notes.map((n) => h('div', { text: n })));

  const canRun = Boolean(seg && seg.paragraphs.length && hasKey() && !running && !state.ui.checklistBusy);
  $('btn-analyze').disabled = !canRun;
  $('btn-checklist').disabled = !canRun;
  $('btn-checklist').textContent = state.ui.checklistBusy ? '生成中…' : '生成本章清单';
  $('chk-auto').checked = Boolean(state.settings.autoAnalyze);
  $('chk-highlight').checked = Boolean(state.settings.highlight);
  $('chk-legend').checked = state.settings.legend !== false;
  $('sel-scheme').value = currentScheme();
}

function renderTabs() {
  for (const btn of $('tabs').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.tab === state.ui.tab);
  }
}

// force 为 false 时不重画设置页，免得用户正在输入的内容被冲掉。
function renderPanel(force) {
  const panel = $('panel');
  const tab = state.ui.tab;
  if (tab === 'settings' && !force) return;
  const scrollTop = panel.scrollTop;
  const ch = currentChapter();
  let nodes;
  if (tab === 'paragraphs') nodes = paragraphsView(ch);
  else if (tab === 'points') nodes = pointsView(ch);
  else if (tab === 'debug') nodes = debugView(ch);
  else nodes = settingsView();
  panel.replaceChildren(...nodes);
  panel.scrollTop = scrollTop;

  if (tab === 'paragraphs' && state.ui.scrollToVisible) {
    state.ui.scrollToVisible = false;
    const first = panel.querySelector('.card.visible');
    if (first) first.scrollIntoView({ block: 'start' });
  }
}

function statusOf(session, p, inflight) {
  if (Object.hasOwn(session.results, p.id)) return 'done';
  if (inflight.has(p.id)) return 'running';
  if ((session.failures[p.id] || 0) >= 2) return 'failed';
  return 'pending';
}

// 当前配色方案的 id。设置里没有或未知的值按默认方案算。
function currentScheme() {
  return LS.resolveScheme(state.settings.lineScheme);
}

// 一个划线类型的文字，用 CSS 下划线画出和正文一样的颜色和线型。
// 颜色和线型取自当前配色方案（solid、wavy、dashed 正好是 text-decoration-style 的取值），粗细在 .mark 里。
function markSpan(type, text) {
  const st = LS.typeStyle(currentScheme(), type);
  const span = h('span', { class: 'mark', text });
  span.style.textDecorationStyle = st.line;
  span.style.textDecorationColor = `rgba(${st.rgb}, ${st.opacity})`;
  return span;
}

// 划线句：每句单独一个 span，多句之间用省略号连接。keys 是 keySentences 的返回值。
function keyLineNodes(keys) {
  const nodes = [];
  keys.forEach((k, i) => {
    if (i > 0) nodes.push('……');
    nodes.push(markSpan(k.type, k.text));
  });
  return nodes;
}

function paragraphsView(ch) {
  const seg = ch ? segmentOf(ch) : null;
  if (!seg || seg.paragraphs.length === 0) {
    return [h('div', { class: 'empty', text: '还没有读到段落。' })];
  }
  const analyzer = currentAnalyzer();
  const session = viewSession(ch);
  const inflight = analyzer.getInflight(ch);
  const visible = new Set(state.position.visiblePageIds);

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h(
      'label',
      null,
      h('input', {
        type: 'checkbox',
        checked: state.ui.onlyCurrent,
        onchange: (e) => {
          state.ui.onlyCurrent = e.target.checked;
          state.ui.scrollToVisible = true;
          renderPanel(true);
        },
      }),
      ' 只看当前页',
    ),
    // 图例：三种线型各配名称，画法和段落卡片里的划线句一样
    h('div', { class: 'legend' }, MARK_TYPE_IDS.map((id) => markSpan(id, MARK_TYPES[id].name))),
  );

  const cards = [];
  for (const p of seg.paragraphs) {
    const onVisiblePage = p.pageIds.some((id) => visible.has(id));
    if (state.ui.onlyCurrent && !onVisiblePage) continue;

    if (p.kind === 'heading') {
      cards.push(h('div', { class: 'card heading' + (onVisiblePage ? ' visible' : ''), text: p.text }));
      continue;
    }

    const status = statusOf(session, p, inflight);
    const result = status === 'done' ? session.results[p.id] : null;
    const label = result ? LABELS[result.label] : null;
    const snippet = p.text.length > 24 ? p.text.slice(0, 24) + '…' : p.text;
    const row = h('div', { class: 'row' });
    if (label) row.append(h('span', { class: 'chip', bg: label.color, text: label.name }));
    if (result && result.skippable) row.append(h('span', { class: 'chip skip', text: '可跳过' }));
    if (status === 'pending') row.append(h('span', { class: 'chip pending', text: '未分析' }));
    if (status === 'running') row.append(h('span', { class: 'chip pending', text: '分析中' }));
    if (status === 'failed') row.append(h('span', { class: 'chip failed', text: '失败' }));
    if (p.partialStart) row.append(h('span', { class: 'chip partial', text: '段首未加载全' }));

    // 划线句原文：已分析且 marks 非空时显示，每句按类型画线，多句之间用省略号连接
    const keys = keySentences(p, result);
    const card = h(
      'div',
      {
        class: 'card' + (onVisiblePage ? ' visible' : '') + (result && result.skippable ? ' skippable' : ''),
      },
      row,
      result && result.summary ? h('div', { class: 'summary', text: result.summary }) : null,
      keys.length ? h('div', { class: 'keyline' }, keyLineNodes(keys)) : null,
      result && result.skippable && result.reason ? h('div', { class: 'reason', text: `跳过理由：${result.reason}` }) : null,
      h('div', { class: 'snippet', text: `${p.id} · ${snippet}` }),
    );
    if (label) card.style.borderLeftColor = label.color;
    cards.push(card);
  }
  if (cards.length === 0) cards.push(h('div', { class: 'empty', text: '当前页没有段落。' }));
  return [toolbar, ...cards];
}

function pointsView(ch) {
  const session = viewSession(ch);
  const out = [];
  if (session.checklist) {
    out.push(h('h3', { text: '本章清单' }));
    if (session.checklist.overview) out.push(h('div', { text: session.checklist.overview }));
    out.push(
      h(
        'ul',
        { class: 'list' },
        session.checklist.checklist.map((item) =>
          h(
            'li',
            null,
            item.point,
            item.paragraphIds.length ? h('span', { class: 'pid', text: item.paragraphIds.join(' ') }) : null,
          ),
        ),
      ),
    );
  }
  out.push(h('h3', { text: '要点' }));
  out.push(
    session.keyPoints.length
      ? h('ul', { class: 'list' }, session.keyPoints.map((k) => h('li', { text: k })))
      : h('div', { class: 'empty', text: '还没有要点。' }),
  );
  out.push(h('h3', { text: '术语' }));
  out.push(
    session.terms.length
      ? h(
          'ul',
          { class: 'list' },
          session.terms.map((t) => h('li', { class: 'term' }, h('b', { text: t.term }), `：${t.explain}`)),
        )
      : h('div', { class: 'empty', text: '还没有术语。' }),
  );
  return out;
}

function table(headers, rows, rowClass) {
  return h(
    'table',
    { class: 'dbg' },
    h('thead', null, h('tr', null, headers.map((x) => h('th', { text: x })))),
    h(
      'tbody',
      null,
      rows.map((r) => h('tr', { class: rowClass ? rowClass(r) : null }, r.cells.map((c) => h('td', { text: String(c ?? '') })))),
    ),
  );
}

function debugView(ch) {
  const out = [];
  const book = state.book;
  out.push(h('h3', { text: '书' }));
  out.push(
    h(
      'div',
      { class: 'kv' },
      h('span', { text: 'key' }),
      h('span', { text: book ? book.key : '' }),
      h('span', { text: 'title' }),
      h('span', { text: book ? book.title : '' }),
      h('span', { text: 'url' }),
      h('span', { text: book ? book.url : '' }),
    ),
  );

  const seg = ch ? segmentOf(ch) : null;
  const session = viewSession(ch);

  out.push(h('h3', { text: '本章累计 usage' }));
  const u = session.usage;
  const total = u.promptHit + u.promptMiss;
  const cost = (u.promptMiss * PRICE.miss + u.promptHit * PRICE.hit + u.completion * PRICE.out) / 1e6;
  out.push(
    h('div', {
      class: 'msg',
      text:
        `请求 ${u.requests} 次 · 输入命中 ${u.promptHit} / 未命中 ${u.promptMiss}` +
        `（命中率 ${total ? Math.round((u.promptHit / total) * 100) : 0}%） · 输出 ${u.completion}` +
        ` · 按非高峰价估算约 $${cost.toFixed(4)}`,
    }),
  );

  const stat = summarizeResults(session.results);
  const byLabel = Object.keys(LABELS)
    .map((id) => `${LABELS[id].name} ${stat.byLabel[id]}`)
    .join(' · ');
  const byMark = MARK_TYPE_IDS.map((id) => `${MARK_TYPES[id].name} ${stat.byMark[id]}`).join(' · ');
  const ratio = stat.ratio == null ? '-' : `${(stat.ratio * 100).toFixed(1)}%（划线 ${stat.keyChars} 字 / 正文 ${stat.chars} 字）`;
  out.push(
    h('div', {
      class: 'msg',
      text: `已分析 ${stat.analyzed} 段 · ${byLabel} · 可跳过 ${stat.skippable} 段 · 划线句 ${byMark} · 划线占比 ${ratio}`,
    }),
  );

  out.push(
    h(
      'div',
      { class: 'btn-row' },
      h('button', {
        type: 'button',
        text: '导出样本',
        disabled: state.tab.id == null || !state.contentOk,
        onclick: onExport,
      }),
      h('button', { type: 'button', text: state.ui.clearArmed ? '再点一次确认清除' : '清除本章缓存', disabled: !ch, onclick: onClear }),
    ),
  );
  if (state.ui.exportMsg) out.push(h('div', { class: 'msg' + (state.ui.exportErr ? ' err' : ''), text: state.ui.exportMsg }));

  if (!seg) {
    out.push(h('div', { class: 'empty', text: '没有页数据。' }));
    return out;
  }

  out.push(
    h(
      'details',
      { open: true },
      h('summary', { text: `页列表（${seg.diagnostics.pages.length} 页，共 ${seg.diagnostics.totalChars} 字，正文字号 ${seg.diagnostics.bodyFontSize ?? '-'}）` }),
      table(
        ['pageId', 'begin', 'idx', '字数', 'left', 'right', 'font'],
        seg.diagnostics.pages.map((p) => ({
          cells: [p.pageId, p.beginOffset, p.pageIndex, p.chars, p.leftMargin, p.rightEdge == null ? '' : Math.round(p.rightEdge), p.bodyFontSize],
        })),
      ),
      seg.diagnostics.images.length ? h('div', { class: 'note', text: `图片 ${seg.diagnostics.images.length} 张；页面不连续 ${seg.diagnostics.discontinuities.length} 处` }) : null,
    ),
  );

  out.push(
    h(
      'details',
      { open: true },
      h('summary', { text: `分段预览（${seg.paragraphs.length} 段）` }),
      table(
        ['start', 'kind', 'signals', '头尾', '前 40 字'],
        seg.paragraphs.map((p) => ({
          cells: [
            p.start,
            p.kind,
            p.signals.join(','),
            (p.partialStart ? '头半' : '') + (p.partialEnd ? ' 尾半' : ''),
            p.text.slice(0, 40),
          ],
        })),
      ),
    ),
  );

  out.push(
    h(
      'details',
      { open: true },
      h('summary', { text: `批次日志（最近 ${session.batches.length} 条）` }),
      table(
        ['时间', '类型', '耗时', '段', '字', '命中', '未命中', '输出', '结果'],
        [...session.batches].reverse().map((b) => ({
          bad: !b.ok,
          cells: [
            fmtTime(b.at),
            b.kind === 'checklist' ? '清单' : '批次',
            `${b.ms} ms`,
            b.paragraphs,
            b.chars,
            b.usage ? b.usage.promptHit : '',
            b.usage ? b.usage.promptMiss : '',
            b.usage ? b.usage.completion : '',
            b.ok ? (b.error ? `成功（${b.error}）` : '成功') : `失败：${b.error || ''}`,
          ],
        })),
        (r) => (r.bad ? 'bad' : null),
      ),
    ),
  );
  return out;
}

function field(label, input, note) {
  return h('div', { class: 'field' }, h('label', { text: label }), input, note ? h('div', { class: 'note', text: note }) : null);
}

function settingsView() {
  const s = state.settings;
  const inputs = {
    apiKey: h('input', { type: 'password', value: s.apiKey, autocomplete: 'off', placeholder: 'sk-…' }),
    baseUrl: h('input', { type: 'text', value: s.baseUrl }),
    model: h('input', { type: 'text', value: s.model, list: 'model-options' }),
    temperature: h('input', { type: 'number', value: String(s.temperature), step: '0.1', min: '0', max: '2' }),
    maxBatchChars: h('input', { type: 'number', value: String(s.maxBatchChars), step: '100', min: '200' }),
  };
  const msg = h('div', { class: 'msg' });
  const showMsg = (text, isErr) => {
    msg.className = 'msg' + (isErr ? ' err' : '');
    msg.textContent = text;
  };

  const read = () => {
    const temperature = Number(inputs.temperature.value);
    const maxBatchChars = Math.round(Number(inputs.maxBatchChars.value));
    return {
      apiKey: inputs.apiKey.value.trim(),
      baseUrl: inputs.baseUrl.value.trim() || DEFAULT_SETTINGS.baseUrl,
      model: inputs.model.value.trim() || DEFAULT_SETTINGS.model,
      temperature: Number.isFinite(temperature) && temperature >= 0 && temperature <= 2 ? temperature : DEFAULT_SETTINGS.temperature,
      maxBatchChars: Number.isFinite(maxBatchChars) && maxBatchChars >= 200 ? maxBatchChars : DEFAULT_SETTINGS.maxBatchChars,
    };
  };

  const saveBtn = h('button', {
    type: 'button',
    text: '保存',
    onclick: async () => {
      await saveSettings(read());
      showMsg('已保存', false);
      scheduleRender();
      scheduleAnalyze(currentChapter() ? [currentChapter()] : []);
    },
  });
  const testBtn = h('button', {
    type: 'button',
    text: '测试连接',
    onclick: async () => {
      testBtn.disabled = true;
      showMsg('测试中…', false);
      // 用表单里当前填的值测试，不要求先保存；不重画设置页，免得冲掉输入框
      const r = await testConnection(read());
      showMsg(r.ok ? `连接成功，耗时 ${r.ms} ms` : `连接失败（${r.ms} ms）：${r.error}`, !r.ok);
      testBtn.disabled = false;
    },
  });

  return [
    field('API key', inputs.apiKey, '只保存在本机 chrome.storage.local。'),
    field('baseUrl', inputs.baseUrl, '换成别的域名时，需要在 manifest.json 的 host_permissions 里加上对应的域名。'),
    field('模型', inputs.model),
    h('datalist', { id: 'model-options' }, MODEL_OPTIONS.map((m) => h('option', { value: m }))),
    field('temperature', inputs.temperature),
    field('每批字数上限', inputs.maxBatchChars),
    h('div', { class: 'btn-row' }, saveBtn, testBtn),
    msg,
  ];
}

// ---------- 按钮 ----------

async function onExport() {
  state.ui.exportErr = false;
  state.ui.exportMsg = '导出中…';
  renderPanel(true);
  try {
    const r = await chrome.tabs.sendMessage(state.tab.id, { type: MSG.EXPORT });
    if (!r || !r.ok) throw new Error((r && r.error) || '内容脚本没有返回结果');
    state.ui.exportMsg = `已导出 ${r.filename}（${r.pages} 页，${Math.round(r.bytes / 1024)} KB）。请把下载的文件放进 fixtures/。`;
  } catch (err) {
    state.ui.exportErr = true;
    state.ui.exportMsg = `导出失败：${err.message || err}`;
  }
  renderPanel(true);
}

async function onClear() {
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  if (!ch || !analyzer) return;
  // 侧边栏里不一定支持 confirm 弹窗，改成点两次确认：第一次只改按钮文字，5 秒内再点才清除。
  if (!state.ui.clearArmed) {
    state.ui.clearArmed = true;
    renderPanel(true);
    setTimeout(() => {
      if (!state.ui.clearArmed) return;
      state.ui.clearArmed = false;
      renderPanel(true);
    }, 5000);
    return;
  }
  state.ui.clearArmed = false;
  await analyzer.clearChapter(ch);
  state.errors.delete(ch);
  state.ui.checklistError = '';
  scheduleRender();
}

async function onAnalyze() {
  const ch = currentChapter();
  if (!ch) return;
  await runAnalyze(ch, true);
}

async function onChecklist() {
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  const seg = ch ? segmentOf(ch) : null;
  if (!ch || !analyzer || !seg) return;
  state.ui.checklistBusy = true;
  state.ui.checklistError = '';
  scheduleRender();
  try {
    const r = await analyzer.generateChecklist(ch, seg.paragraphs);
    if (r.ok) state.ui.tab = 'points';
    else state.ui.checklistError = r.error;
  } catch (err) {
    state.ui.checklistError = String(err && err.message ? err.message : err);
  }
  state.ui.checklistBusy = false;
  renderTabs();
  renderPanel(true);
  scheduleRender();
}

// ---------- 初始化 ----------

function init() {
  $('btn-analyze').addEventListener('click', () => onAnalyze().catch((e) => console.error('[dra]', e)));
  $('btn-checklist').addEventListener('click', () => onChecklist().catch((e) => console.error('[dra]', e)));
  $('chk-auto').addEventListener('change', async (e) => {
    await saveSettings({ autoAnalyze: e.target.checked });
    if (e.target.checked && currentChapter()) scheduleAnalyze([currentChapter()]);
    scheduleRender();
  });
  $('chk-highlight').addEventListener('change', async (e) => {
    await saveSettings({ highlight: e.target.checked });
    scheduleRender();
  });
  $('chk-legend').addEventListener('change', async (e) => {
    await saveSettings({ legend: e.target.checked });
    scheduleRender();
  });
  const scheme = $('sel-scheme');
  scheme.replaceChildren(...LS.SCHEME_IDS.map((id) => h('option', { value: id, text: LS.SCHEMES[id].name })));
  scheme.addEventListener('change', async (e) => {
    await saveSettings({ lineScheme: LS.resolveScheme(e.target.value) });
    scheduleRender();
  });
  $('tabs').addEventListener('click', (e) => {
    const tab = e.target && e.target.dataset && e.target.dataset.tab;
    if (!tab) return;
    state.ui.tab = tab;
    if (tab === 'paragraphs') state.ui.scrollToVisible = true;
    renderTabs();
    renderPanel(true);
  });

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.tabs.onActivated.addListener(() => refreshTab().catch((e) => console.error('[dra]', e)));
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tabId !== state.tab.id) return;
    if (info.status === 'complete' || info.url) refreshTab().catch((e) => console.error('[dra]', e));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    state.settings = { ...DEFAULT_SETTINGS, ...(changes[SETTINGS_KEY].newValue || {}) };
    scheduleRender();
  });

  loadSettings()
    .then(() => refreshTab())
    .then(() => {
      render();
      renderPanel(true);
    })
    .catch((e) => console.error('[dra] 初始化失败', e));
  render();
}

init();

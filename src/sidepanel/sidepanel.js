// 侧边栏：界面 + 调度。
// 内容脚本通过消息上报页数据，这里按章节在内存里保存、分段，再交给 analyzer 调用模型接口（DeepSeek、智谱 GLM 或通义千问，见设置里的服务商）。
// 分析结果写进 chrome.storage.local，内容脚本自己读取并画高亮，两边不互相发消息。
// 所有来自书里的文字都用 textContent 渲染，不使用 innerHTML。

import {
  MSG,
  SETTINGS_KEY,
  DEFAULT_SETTINGS,
  ANALYZE,
  LABELS,
  MARK_TYPES,
  MARK_TYPE_IDS,
  POINTS_SCOPES,
  POINTS_SCOPE_IDS,
  seenKey,
  sessionKey,
  bookStateKey,
} from '../lib/config.js';
import { segmentChapter, overlappedPages } from '../lib/segment.js';
import { sectionTopStatus } from '../lib/sections.js';
import { createAnalyzer, selectCandidates, emptySession, keySentences, summarizeResults } from '../lib/analyzer.js';
import { chapterComparator, orderLoadedPages, heldIds, pagesOf, refillDecision, recheckAfterRun } from '../lib/refill.js';
import { chatJson, testConnection } from '../lib/deepseek.js';
import { PROMPT_VERSION } from '../lib/prompt.js';
import { createTraceLog, visibleProgress, formatTrace, clockText, dateTimeText } from '../lib/trace.js';
import { parseModelJson } from '../lib/validate.js';
import { activeTabQuery, inPanelWindow, shouldRefreshOnUpdate, shouldRebindOnMessage } from '../lib/panel-tab.js';
import {
  SUITABILITY_PROMPT,
  cleanTitle,
  pickSample,
  buildSuitabilityMessage,
  validateSuitability,
  normalizeBookRecord,
  normalizeBookInfo,
  bookAuto,
} from '../lib/suitability.js';
import {
  PROVIDERS,
  PROVIDER_IDS,
  resolveProvider,
  priceOf,
  requestOptions,
  normalizeSettings,
  switchProvider,
  settingsFromForm,
} from '../lib/providers.js';
import {
  pageOrder,
  compareChapters,
  screenScope,
  paragraphsOnPages,
  pointsForParagraphs,
  termsInText,
  leftChapterAtEnd,
  latestSummary,
  uncoveredPoints,
  normalizeStaticPages,
  staticPagesByChapter,
  staticLocations,
  formatLocation,
  pointRef,
  pointFirstLocation,
  locationHint,
  reasonWithPages,
  sortByMentions,
} from '../lib/points.js';

// 划线配色方案：src/content/line-style.js 是 classic script，由 sidepanel.html 在本脚本之前加载，挂在 globalThis 上。
const LS = globalThis.DraLineStyle;
// 选句：src/content/mark-select.js 同样是 classic script。正文（content.js）和侧边栏都用它按划线比例从候选里选出要画的句子，
// 所以段落卡片里的划线句和正文上画出来的是同一批。
const MS = globalThis.DraMarkSelect;

const TOP_NAME = '重点'; // 3 级的重点句在图例里的名字（和 src/content/legend.js 的 LEGEND_ITEMS 里的一致）

const ANALYZE_DEBOUNCE_MS = 500;
const JUDGE_DEBOUNCE_MS = 500; // 判断一本书适不适合逐段分析的防抖
const BOOK_INFO_WAIT_MS = 3000; // 书籍信息可能比页数据晚到，第一次判断前最多等这么久，等不到就只用书名和正文
const JUDGE_MAX_TOKENS = 300; // 判断请求的输出上限，只输出一小段 json
const RENDER_DEBOUNCE_MS = 60;
const SEEN_SAVE_DEBOUNCE_MS = 1000; // 看过的段落写回存储的去抖
const SEEN_MARK_DEBOUNCE_MS = 150; // 页数据到达后补记看过的段落的去抖（页数据是一页一条消息，不能每条都重新分段）
const TRACE_MAX = 300; // 调试日志最多保留最近这么多条（见 trace.js）

const state = {
  // 侧边栏所在窗口的 id，打开时取一次，拿不到时是 null；只跟这个窗口里的当前标签页走（见 src/lib/panel-tab.js）
  windowId: null,
  tab: { id: null, url: '' },
  book: null,
  contentOk: null, // true：内容脚本有响应；false：没有；null：还不知道
  hint: '',
  pages: new Map(), // chapterId -> Map(pageId -> Page)
  versions: new Map(), // chapterId -> 页数据版本号，用来判断分段缓存是否过期
  segCache: new Map(), // chapterId -> { version, result }
  position: { chapterId: null, visiblePageIds: [] },
  // 阅读器的全书页码表（内容脚本从阅读器里读到的），整理过：{ count, byChapter }，byChapter 是 Map(章节 id -> 这一章的项)。
  // 没有读到时是 null，这时要点和段落不显示页码。换书时清空。
  staticPages: null,
  // 当前这本书的书籍信息（内容脚本从阅读器里读到的书名、作者、得到的分类、简介），整理过：{ title, author, category, intro }。
  // 没有读到时是 null。换书时清空。
  bookInfo: null,
  bookSince: 0, // 当前这本书第一次出现的时间（applyBook 换书时记下），判断前用它决定还要不要等书籍信息
  // 按书记录：bookKey -> { auto, judge }（整理方式见 suitability.js 的 normalizeBookRecord）。
  // 还没从存储读出来的书没有这个键。换书不清，一本书只读一次。
  books: new Map(),
  bookLoading: new Map(), // bookKey -> 正在读取这本书的记录的 Promise
  judging: new Set(), // 正在判断适不适合逐段分析的 bookKey
  // bookKey -> 错误文字。判断请求出错（接口错误、返回不合法）或记录读不出来时记下：这个侧边栏打开期间这本书按适合处理，
  // 不再重试。判断请求出错时记录里另存 retry: true，下次打开侧边栏一定再问模型，不走"以前分析过"的捷径。
  judgeFailed: new Map(),
  rejudge: new Set(), // 设置页点了"重新判断"、还没判断完的 bookKey：判断时不走"以前分析过"的捷径，一定问模型
  judgeTimer: null, // 判断的防抖定时器，全书共用一个；等书籍信息时也用它
  lastChapter: null, // 最近一次上报页所属的章节
  settings: normalizeSettings(null, DEFAULT_SETTINGS),
  analyzers: new Map(), // bookKey -> analyzer
  refillTimer: null, // 补齐式分析的防抖定时器，全书一个
  refillForce: false, // 防抖期间有没有收到要求强制补齐的调用
  refill: null, // 最近一次补齐判断的结果 { ...refillDecision 的返回值, at }，调试信息里显示
  errors: new Map(), // chapterId -> 最近一次分析的错误信息
  loadingSessions: new Set(),
  // 看过的段落：seenKey -> { key, ids: Set(段落id), loaded, loading, noWrite, dirty }。
  // 用 seenKey（含书 key）做键，换书不用清，段落 id 在不同章之间会重复，所以一章一份。
  seen: new Map(),
  seenTimer: null,
  seenMarkTimer: null,
  termsRequested: new Set(), // 已经请求过读取术语缓存的 bookKey
  // 调试日志：翻页之后还没分析好的那一次翻页 { seq, at, key }（key 是当时的可见页），可见页上的段落都分析好了就记一条"就绪"。
  // 再翻页、换书、清空日志时丢掉。flipSeq 是翻页事件的编号，只增不减。
  flipWatch: null,
  flipSeq: 0,
  refillSig: '', // 上一条补齐判断日志的内容，连续两次一样时不重复记
  ui: {
    uncoveredOpen: false, // "之后记下的"折叠块是否展开（render 会重建 DOM，展开状态要记在这里）
    allPointsOpen: false, // "阅读中记下的全部"折叠块是否展开
    debugOpen: false, // 设置页里"调试信息"折叠块是否展开（展开时才构建调试内容，并随渲染刷新）
    tab: 'paragraphs',
    onlyCurrent: false,
    scrollToVisible: false,
    checklistBusy: false, // 正在生成本章清单：全书同一时间只生成一份，按钮禁用，onChecklist 也据此挡住重复点击
    checklistError: '',
    scopeOverride: null, // 手动生成清单后临时切到"本章"，不改设置里记住的范围；点范围按钮时清掉
    exportMsg: '',
    exportErr: false,
    // "清除本章缓存"点过一次、正在等第二次确认时，记下点第一次时的书和章 { bookKey, chapterId }，没有时是 null。
    // 第二次点时当前书和章必须还是它，否则当作重新点第一次，不会清掉另一章。
    clearArmed: null,
    clearMsg: '', // 清除之后显示的结果，只在清除的那一章显示（clearMsgChapter）
    clearMsgChapter: null,
    traceMsg: '', // 调试日志的复制结果文字，调试信息每次刷新都重建，要记在这里
    traceErr: false,
    traceText: '', // 复制失败时显示的整段日志；为空表示不显示文本框
    pagesOpen: false, // 调试信息里页列表、分段预览、批次日志三个折叠块是否展开，默认收起
    segmentsOpen: false,
    batchesOpen: false,
  },
};

// 调试日志：侧边栏打开期间一直记，不管调试信息有没有展开；只在内存里，不写存储。事件和字段见 src/lib/trace.js。
// 日志里不放书的正文、提示词和模型输出，只记 id、数量、字数、耗时和错误文字。
const traceLog = createTraceLog({ max: TRACE_MAX });

function trace(type, data) {
  traceLog.add(type, data);
}

// 记日志的代码出错不能影响侧边栏本来的流程
function safely(fn) {
  try {
    fn();
  } catch (err) {
    console.warn('[dra] 记录调试日志出错', err);
  }
}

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

// analyzer 用的 client：服务商、模型、地址、key、temperature 每次请求时从当前设置里取。
function client(req) {
  const s = state.settings;
  return chatJson({
    provider: s.provider,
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
      onTrace: onAnalyzerTrace,
    });
    state.analyzers.set(book.key, a);
  }
  return a;
}

// analyzer 的一轮分析、每次请求的开始和结束，原样记进调试日志。
// 请求开始时另外算一个字段：这次请求涉及的页里有几页是现在的可见页，直接回答"是不是翻到之后才请求"。
function onAnalyzerTrace(event) {
  const { type, ...data } = event;
  if (type === 'request-start') {
    const visible = new Set(state.position.visiblePageIds);
    data.visiblePageCount = Array.isArray(data.pageIds) ? data.pageIds.filter((id) => visible.has(id)).length : 0;
  }
  trace(type, data);
}

function currentAnalyzer() {
  return state.book ? analyzerFor(state.book) : null;
}

// 见过的所有 API key（包括后来改掉的）。调试日志整理成文字时要把它们替换掉，改掉的旧 key 也可能留在之前的错误文字里。
const knownKeys = new Set();

function rememberKeys() {
  const s = state.settings;
  for (const k of [s.apiKey, ...Object.values(s.profiles || {}).map((p) => p && p.apiKey)]) {
    if (typeof k === 'string' && k.trim()) knownKeys.add(k);
  }
}

async function loadSettings() {
  state.settings = normalizeSettings(await storage.get(SETTINGS_KEY), DEFAULT_SETTINGS);
  rememberKeys();
}

async function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  rememberKeys();
  await storage.set(SETTINGS_KEY, state.settings);
}

// ---------- 按书的记录 ----------
// 每本书一份 { auto, judge }：auto 是用户在这本书上手动设的自动分析开关（null 表示没设过），
// judge 是第一次打开时判断适不适合逐段分析的结果。"自动分析"复选框和"仍然分析"按钮改的都是 auto，只影响这一本书。

// 把一本书的记录从存储读进 state.books，每本书只读一次，返回 Promise。读完后重新判断、补齐和渲染。
// 存储读不出来时按"没有记录"处理，同时记进 judgeFailed：这个侧边栏打开期间这本书按适合处理，不发判断请求，
// 免得判断的结果盖掉读不出来的旧记录。
function loadBookRecord(key) {
  if (state.books.has(key)) return Promise.resolve(state.books.get(key));
  let loading = state.bookLoading.get(key);
  if (!loading) {
    loading = storage
      .get(bookStateKey(key))
      .then((raw) => normalizeBookRecord(raw))
      .catch((err) => {
        console.error('[dra] 读取这本书的记录失败', err);
        state.judgeFailed.set(key, `读取这本书的记录失败：${String(err && err.message ? err.message : err)}`);
        return normalizeBookRecord(null);
      })
      .then((record) => {
        state.bookLoading.delete(key);
        if (!state.books.has(key)) state.books.set(key, record);
        scheduleJudge();
        scheduleRefill();
        scheduleRender();
        return state.books.get(key);
      });
    state.bookLoading.set(key, loading);
  }
  return loading;
}

// 改一本书的记录：合并 patch 之后马上更新内存（调用方紧接着的 scheduleRefill 要看到新的值），再写存储。
// 记录还没读出来时先等读完，免得盖掉存储里已有的。
async function saveBookRecord(key, patch) {
  if (!state.books.has(key)) await loadBookRecord(key);
  const next = normalizeBookRecord({ ...state.books.get(key), ...patch });
  state.books.set(key, next);
  scheduleRender();
  await storage.set(bookStateKey(key), next);
}

// 当前这本书现在要不要自动分析：true、false，null 表示还不知道（记录没读出来，或者还没判断）。
// 判断出错的书（judgeFailed）按适合处理，所以没有判断结果时返回 true。全局设置、手动设置、判断结果的优先级见 bookAuto。
function bookAutoState() {
  const book = state.book;
  if (!book) return null;
  const record = state.books.get(book.key);
  if (!record) return null;
  const auto = bookAuto(record, state.settings.autoAnalyze);
  return auto === null && state.judgeFailed.has(book.key) ? true : auto;
}

// ---------- 页数据与分段 ----------

function resetBookData() {
  state.pages = new Map();
  state.versions = new Map();
  state.segCache = new Map();
  state.position = { chapterId: null, visiblePageIds: [] };
  state.staticPages = null;
  state.bookInfo = null;
  state.lastChapter = null;
  state.errors = new Map();
  state.loadingSessions = new Set();
  clearTimeout(state.refillTimer);
  state.refillTimer = null;
  state.refillForce = false;
  state.refill = null;
  state.flipWatch = null;
  state.refillSig = '';
}

// 内容脚本上报的 book 与当前不同（翻到别的书）时，丢弃旧书的页数据。
// 这本书的按书记录第一次见到时从存储读出来（loadBookRecord）。
function applyBook(book) {
  if (!book || !book.key) return;
  if (!state.book || state.book.key !== book.key) {
    trace('action', { name: state.book ? '换书' : '读到书', detail: `书 key ${book.key}` });
    resetBookData();
    state.bookSince = Date.now();
  }
  state.book = book;
  loadBookRecord(book.key);
}

// 记下内容脚本转来的书籍信息。内容来自页面，先整理（只留四个字符串字段，按上限截断），都是空的就当没有。
function setBookInfo(raw) {
  state.bookInfo = normalizeBookInfo(raw);
}

// 记下内容脚本转来的阅读器页码表。内容来自页面，先整理（丢掉不合法的项），整理后一项都不剩就当没有表。
function setStaticPages(raw) {
  const pages = normalizeStaticPages(raw);
  state.staticPages = pages.length ? { count: pages.length, byChapter: staticPagesByChapter(pages) } : null;
}

// 页 id 相同的页直接覆盖。重新分页（改窗口宽度、开关侧边栏、改字号）之后页 id 全变，
// 新到的页和旧版式里已有的页偏移范围重叠，要把旧页删掉，否则新旧两套页会在分段时交错拼在一起（判断见 segment.js 的 overlappedPages）。
// 段落 id 是章节加段落起始偏移，和分页无关，所以分析结果不受影响。
// 返回 { touched, details }：touched 是这次有页到达的章节 id 的集合；details 是每章一项
// { chapterId, count, added, removed, pageIds }，给调试日志用：count 是这次到了几页，added 是其中原来没有的，
// removed 是重新分页时删掉的旧页数。
function mergePages(pages) {
  const touched = new Set();
  const details = [];
  const incoming = new Map(); // chapterId -> 这次新到的这一章的页
  for (const p of pages || []) {
    if (!p || !p.chapterId || !p.pageId) continue;
    if (!incoming.has(p.chapterId)) incoming.set(p.chapterId, []);
    incoming.get(p.chapterId).push(p);
    state.lastChapter = p.chapterId;
  }
  for (const [ch, list] of incoming) {
    let m = state.pages.get(ch);
    if (!m) {
      m = new Map();
      state.pages.set(ch, m);
    }
    const known = new Set(m.keys());
    const gone = overlappedPages(m, list);
    for (const id of gone) m.delete(id);
    for (const p of list) m.set(p.pageId, p);
    touched.add(ch);
    details.push({
      chapterId: ch,
      count: list.length,
      added: list.filter((p) => !known.has(p.pageId)).length,
      removed: gone.length,
      pageIds: list.map((p) => p.pageId),
    });
  }
  for (const ch of touched) state.versions.set(ch, (state.versions.get(ch) || 0) + 1);
  return { touched, details };
}

// 页到达之后记进调试日志，每章一条。source：message（页消息）或 snapshot（快照）。
function tracePages(details, source) {
  safely(() => {
    for (const d of details) trace('pages', { ...d, source });
  });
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

// 已加载的页，按章整理成 Map(chapterId -> 页 id 数组)，给 points.js 的函数用。
function pagesByChapterMap() {
  const out = new Map();
  for (const [ch, pages] of state.pages) out.set(ch, [...pages.keys()]);
  return out;
}

// 段落 id -> 起始偏移，给要点按位置排序用。段落 id 是 'p' + 章内偏移，所以只在同一章里有意义。
function startsOf(session, seg) {
  const starts = new Map();
  for (const [id, r] of Object.entries(session.results)) if (r && Number.isFinite(r.start)) starts.set(id, r.start);
  if (seg) for (const p of seg.paragraphs) if (p.kind === 'text') starts.set(p.id, p.start);
  return starts;
}

// 段落 id -> 位置 { page, para }（阅读器的全书页码、这一页上第几段），没有位置返回 null。给显示出处用。
// 页码来自阅读器的页码表（state.staticPages），按段落的起始偏移查，和窗口大小、字号无关；
// 没有读到页码表，或者表里没有这一章时，所有段落都没有位置。
// 参与计算的段落：当前分段里的正文段落（模型认出的小标题不计数，段首没加载全的计数但自己没有位置），
// 加上分析结果里有、但已经不在当前分段里的段落（侧边栏重开之后前面的页不在内存里，靠结果里记下的 start、end 补上，
// 否则页内第几段会少数前面的段落；重开后第一个加载的页顶上那段，在分段里是段首没加载全的后半截，
// 和结果里记着的那个段落重复，staticLocations 会去掉）。分段里的小标题（kind 为 heading）不放进去。
// session.chapterId 就是这一章的章节 id（emptySession、loadSession 都按章节 id 建立，存储的 key 也由它生成）。
// 每章每次渲染只建一次，不要每个要点建一次。
function locatorFor(session, seg) {
  const chapterPages = state.staticPages ? state.staticPages.byChapter.get(session.chapterId) : null;
  if (!chapterPages) return () => null;
  const items = [];
  const inSeg = new Set();
  if (seg) {
    for (const p of seg.paragraphs) {
      inSeg.add(p.id);
      if (p.kind !== 'text') continue;
      items.push({ id: p.id, start: p.start, end: p.end, heading: isHeadingResult(session, p), partial: p.partialStart === true });
    }
  }
  for (const [id, r] of Object.entries(session.results)) {
    if (inSeg.has(id) || !r || !Number.isFinite(r.start)) continue;
    items.push({ id, start: r.start, end: r.end, heading: r.label === 'heading', partial: false });
  }
  items.sort((a, b) => a.start - b.start);
  const locs = staticLocations(chapterPages, items);
  return (id) => locs.get(id) || null;
}

// 给一章的要点算出处文字。返回一个函数：把 [{ point, ids }] 变成 [{ point, ids, ref, refHint }]，
// ref 是 'p212-2 等 3 处' 这样的文字或 null，refHint 是第一处位置的说明（悬停提示用），没有位置时是空字符串。
// 出处按这一章自己的页码表项和起始偏移算，所以"本屏 + 上屏"跨两章时，每个要点要用它所属那一章的函数。
// starts：调用方已经算好的 startsOf(session, seg)，不传时这里自己算。
function refAdder(session, seg, starts = startsOf(session, seg)) {
  const locOf = locatorFor(session, seg);
  const startOf = (id) => (starts.has(id) ? starts.get(id) : null);
  return (points) =>
    points.map((kp) => ({
      point: kp.point,
      ids: kp.ids,
      ref: pointRef(kp.ids, locOf, startOf),
      refHint: locationHint(pointFirstLocation(kp.ids, locOf, startOf)),
    }));
}

// ---------- 看过的段落 ----------
// 每次位置更新，把当前可见页上的段落并进它所在那一章的"已看过"集合（可见页可能分属两章，各记各的）。
// 要点页的"本章"范围只看已经看过的段落里的要点，阅读器预加载、还没读到的不算。
// 已知局限：段落如果从一个还没加载的页开始，加载后它的 id（起始偏移）会变，所以页边界附近可能漏掉个别段落。

function seenEntry(bookKey, chapterId) {
  const key = seenKey(bookKey, chapterId);
  let entry = state.seen.get(key);
  if (!entry) {
    entry = { key, ids: new Set(), loaded: false, loading: null, noWrite: false, dirty: false };
    state.seen.set(key, entry);
  }
  return entry;
}

// 把存储里的看过的段落读回来并进内存集合，只读一次。读取失败时当作已读，但不再往存储里写，免得盖掉原来的记录。
function loadSeen(entry) {
  if (entry.loaded) return Promise.resolve(entry);
  if (!entry.loading) {
    entry.loading = storage
      .get(entry.key)
      .then((stored) => {
        if (Array.isArray(stored)) for (const id of stored) if (typeof id === 'string') entry.ids.add(id);
      })
      .catch((err) => {
        console.error('[dra] 读取看过的段落失败', err);
        entry.noWrite = true;
      })
      .then(() => {
        entry.loaded = true;
        entry.loading = null;
      });
  }
  return entry.loading.then(() => entry);
}

// 当前章的看过的段落还没读回内存时，异步读一次，读回后重新渲染。
function ensureSeen(entry) {
  if (entry.loaded || entry.loading) return;
  loadSeen(entry).then(() => scheduleRender());
}

function scheduleSeenSave() {
  clearTimeout(state.seenTimer);
  state.seenTimer = setTimeout(() => {
    state.seenTimer = null;
    flushSeen().catch((err) => console.error('[dra] 保存看过的段落出错', err));
  }, SEEN_SAVE_DEBOUNCE_MS);
}

async function flushSeen() {
  for (const entry of state.seen.values()) {
    if (!entry.dirty) continue;
    await loadSeen(entry); // 没读回来之前不写，免得盖掉存储里已有的记录
    if (!entry.dirty) continue;
    entry.dirty = false;
    if (!entry.noWrite) await storage.set(entry.key, [...entry.ids]);
  }
}

// 页 id 列表里涉及的章节（按出现顺序，去重）。
function chaptersOfPages(pageIds) {
  const out = [];
  for (const id of pageIds) {
    const o = pageOrder(id);
    if (o && !out.includes(o.section)) out.push(o.section);
  }
  return out;
}

function markSeen() {
  const book = state.book;
  if (!book) return;
  const visible = state.position.visiblePageIds;
  for (const ch of chaptersOfPages(visible)) {
    const seg = segmentOf(ch);
    if (!seg) continue;
    const pageSet = new Set(visible.filter((id) => {
      const o = pageOrder(id);
      return o && o.section === ch;
    }));
    const entry = seenEntry(book.key, ch);
    let added = false;
    for (const p of paragraphsOnPages(seg.paragraphs, pageSet)) {
      if (p.kind !== 'text' || entry.ids.has(p.id)) continue;
      entry.ids.add(p.id);
      added = true;
    }
    if (added) {
      entry.dirty = true;
      scheduleSeenSave();
    }
  }
}

// 页数据到达之后补记一次看过的段落：位置消息可能比页数据先到，那时分不出段落。
function markSeenSoon() {
  clearTimeout(state.seenMarkTimer);
  state.seenMarkTimer = setTimeout(() => {
    state.seenMarkTimer = null;
    markSeen();
  }, SEEN_MARK_DEBOUNCE_MS);
}

// 这一章看过的段落里的要点，按段落顺序。
function seenPointsOf(session, seg, entry) {
  return pointsForParagraphs(session.keyPoints, entry.ids, startsOf(session, seg));
}

// ---------- 调度 ----------

// 自动分析要同时满足：有书、填了 API key、这本书现在要自动分析（全局设置、手动设置、判断结果都已经算在 bookAutoState 里）。
// 手动的"立即分析""生成本章清单"不看这个。
function canAuto() {
  return Boolean(state.book && hasKey() && bookAutoState() === true);
}

// opts：补齐式分析传 { holdLastPage, visiblePageIds }，原样交给 analyzer.analyzePending。
async function runAnalyze(chapterId, includeTrailing, opts = {}) {
  const book = state.book;
  if (!book) return null;
  const seg = segmentOf(chapterId);
  if (!seg) return null;
  const analyzer = analyzerFor(book);
  const summary = await analyzer.analyzePending(chapterId, seg.paragraphs, { ...opts, includeTrailing });
  if (summary.error) {
    state.errors.set(chapterId, summary.error);
    trace('error', { chapterId, text: summary.error });
  } else {
    state.errors.delete(chapterId);
  }
  scheduleRender();
  return summary;
}

// ---------- 补齐式分析 ----------
// 不再每来一批新页就分析一次：阅读器每翻一屏都会补几页，每批只有一屏左右，批与批的分界太多。
// 现在页数据、位置、设置变化时都只调用 scheduleRefill，由 evaluateRefill 判断要不要分析：
// 从当前屏往后连续分析好的内容少于 2 屏或少于 1000 字时，才把已加载、没分析的段落一次补齐。
// 判断规则在 refill.js，留后和后文参考的做法在 analyzer.js。

// force 为 true 时只要有可发的段落就分析，不看余量（保存设置、打开自动分析）。
// 全书共用一个 500ms 的防抖定时器，防抖期间 force 合并：任何一次传了 true 就是 true。
function scheduleRefill({ force = false } = {}) {
  if (!canAuto()) return;
  if (force) state.refillForce = true;
  clearTimeout(state.refillTimer);
  state.refillTimer = setTimeout(() => {
    state.refillTimer = null;
    const forced = state.refillForce;
    state.refillForce = false;
    evaluateRefill(forced).catch((err) => console.error('[dra] 补齐分析出错', err));
  }, ANALYZE_DEBOUNCE_MS);
}

// 排在 chapterId 后面紧挨着的一章。有页码表时取表里它后面的那一章（表里是全书的章，包括还没加载的）；
// 没有页码表、或者这一章不在表里时，退回到已加载的章里按 compare 排在它后面的第一章
// （这时如果跳读过，可能不是紧挨着的那一章）。后面没有章时返回 null。
function nextChapterOf(chapterId, compare) {
  const table = state.staticPages ? state.staticPages.byChapter : null;
  if (table instanceof Map && table.has(chapterId)) {
    let found = false;
    for (const cid of table.keys()) {
      if (found) return cid;
      if (cid === chapterId) found = true;
    }
    return null;
  }
  let best = null;
  for (const other of state.pages.keys()) {
    if (compare(other, chapterId) > 0 && (best === null || compare(other, best) < 0)) best = other;
  }
  return best;
}

// 这一章要不要留后：紧挨着的下一章还没有加载的页，说明这一章的结尾还没加载全，
// 最后一页上的段落先不分析，留作后文。下一章已经有页，说明这一章的结尾已经加载了，不留后。
// 只看紧挨着的下一章：state.pages 在换书之前只增不减，跳读时留下的更后面章节的页不代表这一章的结尾已经加载。
function holdFor(chapterId, compare) {
  const next = nextChapterOf(chapterId, compare);
  return !(next && state.pages.has(next) && state.pages.get(next).size > 0);
}

// 补齐判断要看的章：可见页所在的章，加上排在最后一个可见章后面紧挨着的一章（读到章末时，下一章的开头也算余量）。
// 别的章不看：state.pages 在换书之前只增不减，跳读时留下的旧页不在读者前面，算进余量会让补齐迟迟不触发，
// 有待分析段落时还会去分析读者没在读的章。
// 还不知道阅读位置（没有可见页）时看全部已加载的章，和以前一样。可见页所在的章还没有页数据时返回 null，等页数据到了再判断。
function refillChapters(visible, compare) {
  if (visible.length === 0) return [...state.pages.keys()];
  const own = chaptersOfPages(visible).filter((ch) => state.pages.has(ch));
  if (own.length === 0) return null;
  own.sort(compare);
  const next = nextChapterOf(own[own.length - 1], compare);
  if (next && state.pages.has(next) && !own.includes(next)) own.push(next);
  return own;
}

// 补齐判断记进调试日志。和上一条补齐判断的内容完全一样（除了时间）时不重复记。
function traceRefill(data) {
  safely(() => {
    const sig = JSON.stringify(data);
    if (sig === state.refillSig) return;
    state.refillSig = sig;
    trace('refill', data);
  });
}

async function evaluateRefill(force) {
  const book = state.book;
  if (!book || !canAuto()) return;
  const analyzer = analyzerFor(book);
  // 可见页只取一次，留后、判断、发给 analyzer 都用同一份。之后位置再变会有新的一次判断
  const visible = state.position.visiblePageIds;
  const compare = chapterComparator(state.staticPages ? state.staticPages.byChapter : null);
  const chapters = refillChapters(visible, compare);
  if (!chapters) {
    traceRefill({ skipped: 'no-pages', force: Boolean(force) });
    return;
  }
  const order = orderLoadedPages(new Map(chapters.map((ch) => [ch, [...state.pages.get(ch).keys()]])), compare);

  // 没分析的段落按三类收集它们所在的页（名词见 refill.js 开头）：
  //   free：可以发的候选段落，去掉留后段落；held：留后段落；blocked：半截结尾，现在发不了。
  // 三类都去掉这一轮已经排上的（正在请求或还在排队）：正在分析的按已覆盖算。不去掉的话，一轮进行中又会判定要分析，
  // analyzer 把它记成 rerun，这一轮结束后马上再跑一轮只带新加载的几页，产生一个很小的批次。
  // 代价是这一轮进行期间新加载的页不会排下一轮，所以一轮正常结束后再判断一次（见下面的 recheckAfterRun），
  // 按同样的规则决定要不要补齐；出错结束时不再判断，接口一直报错时不会反复请求。
  // 每页的字数取分段结果里的 diagnostics.pages（只数字，图片不算），余量的字数按它累加。
  const free = new Set();
  const held = new Set();
  const blocked = new Set();
  const pageChars = new Map();
  for (const ch of chapters) {
    const session = await analyzer.getSession(ch);
    const seg = segmentOf(ch);
    if (!seg) continue;
    for (const pg of seg.diagnostics.pages) pageChars.set(pg.pageId, pg.chars);
    const queued = analyzer.getQueued(ch);
    const open = selectCandidates(session, seg.paragraphs, { includeTrailing: true }).filter((p) => !queued.has(p.id));
    const send = selectCandidates(session, seg.paragraphs, { includeTrailing: false }).filter((p) => !queued.has(p.id));
    const sendIds = new Set(send.map((p) => p.id));
    const heldSet = holdFor(ch, compare) ? heldIds(seg.paragraphs, send, visible) : new Set();
    for (const id of pagesOf(send.filter((p) => !heldSet.has(p.id)))) free.add(id);
    for (const id of pagesOf(send.filter((p) => heldSet.has(p.id)))) held.add(id);
    for (const id of pagesOf(open.filter((p) => !sendIds.has(p.id)))) blocked.add(id);
  }
  // 等待期间换了书（或者关掉了自动分析）就不用判断了。内容脚本每条消息里的 book 都是新对象，所以比较 key，不比较对象
  if (!canAuto() || state.book.key !== book.key) return;

  const d = refillDecision({
    order,
    visiblePageIds: visible,
    freePageIds: free,
    heldPageIds: held,
    blockedPageIds: blocked,
    pageChars,
    targetScreens: ANALYZE.leadScreens,
    targetChars: ANALYZE.leadChars,
    force,
  });
  state.refill = { ...d, at: Date.now() };
  traceRefill({
    analyze: d.analyze,
    reason: d.reason,
    reasonText: REFILL_REASONS[d.reason] || '',
    force: Boolean(force),
    chapters: d.chapters,
    screen: d.screen,
    ahead: d.ahead,
    leadPages: d.leadPages,
    leadChars: d.leadChars,
    targetScreens: d.targetScreens,
    targetChars: d.targetChars,
    hold: d.hold,
    holding: d.holding,
    free: free.size,
    held: held.size,
    blocked: blocked.size,
    blockedPageIds: [...blocked],
  });
  scheduleRender(); // 调试信息里的"后文余量"要刷新
  if (!d.analyze) return;
  for (const ch of d.chapters) {
    // 这一章已经有一轮在跑时，runAnalyze 返回的是那一轮（含排队的 rerun）的 Promise，结束后同样再判断一次。
    // 判断走 scheduleRefill 的防抖，几章同时结束只判断一次。
    // 留不留后：这一章要留后（holdFor），而且留后之后余量仍然够（d.hold）才留，和判断时算可发段落用的是同一个规则。
    runAnalyze(ch, false, { holdLastPage: d.hold && holdFor(ch, compare), visiblePageIds: visible })
      .then((summary) => {
        if (recheckAfterRun(summary)) scheduleRefill();
      })
      .catch((err) => console.error('[dra] 自动分析出错', err));
  }
}

// ---------- 第一次打开一本书时判断适不适合逐段分析 ----------
// 小说、漫画、工具书这类书不需要逐段分析。第一次打开一本书（没有手动设过自动分析，也没有判断过）时判断一次，
// 结果按书存下来，以后不再判断。判断为不适合的书不自动分析，侧边栏顶部提示，可以点"仍然分析"；
// 手动的"立即分析""生成本章清单"不受影响。已经分析过的书直接按适合处理，不发请求。
// 判断出错或返回不合法时，这个侧边栏打开期间按适合处理（拿不准时按适合，效果不会比以前差）。
// 提示词、校验和优先级见 suitability.js。

// 页数据、书籍信息、按书记录读出来、设置变化之后都调用它，由防抖定时器统一进 maybeJudge。
function scheduleJudge() {
  clearTimeout(state.judgeTimer);
  state.judgeTimer = setTimeout(() => {
    state.judgeTimer = null;
    maybeJudge().catch((err) => console.error('[dra] 判断这本书出错', err));
  }, JUDGE_DEBOUNCE_MS);
}

// 这本书以前有没有分析过：存储里这本书有没有至少一章的 session 带分析结果。
// 只看 key 在不在不够：批次请求失败、只生成过本章清单时，分析器也会把没有段落结果的 session 存下来，
// 比如在判断出结果之前手动点了"立即分析"但请求失败，这种书不能算以前分析过。
// chrome.storage.local.getKeys 较新的 Chrome 才有，没有时退回看已加载的章（只看得到已加载的章）。
async function bookHasAnalysis(book) {
  const chapters = [...state.pages.keys()]; // 等待期间可能换书，先记下这本书已加载的章
  try {
    if (typeof chrome.storage.local.getKeys === 'function') {
      const prefix = sessionKey(book.key, '');
      const keys = (await chrome.storage.local.getKeys()).filter((k) => k.startsWith(prefix));
      for (const k of keys) {
        const stored = await storage.get(k);
        const results = stored && typeof stored === 'object' ? stored.results : null;
        if (results && typeof results === 'object' && Object.keys(results).length > 0) return true;
      }
      return false;
    }
  } catch (err) {
    console.warn('[dra] 读取存储的 key 列表失败，改看已加载的章', err);
  }
  const analyzer = analyzerFor(book);
  for (const ch of chapters) {
    const session = await analyzer.getSession(ch);
    if (Object.keys(session.results).length > 0) return true;
  }
  return false;
}

// 这本书的记录已经读出来、而且还没有结果（没手动设过、没判断过、全局设置也开着）。
function needsJudge(key) {
  const record = state.books.get(key);
  return Boolean(record) && bookAuto(record, state.settings.autoAnalyze) === null;
}

// 按顺序检查，不满足就返回，等下一次有变化（页数据、书籍信息、记录、设置）再进来：
//   1. 有书、填了 API key、记录读出来了而且还需要判断，这本书不在判断中，也没有判断失败过。
//   2. 至少有一章能分段，没有正文就没有可判断的。
//   3. 没有书籍信息时，等到离这本书第一次出现满 BOOK_INFO_WAIT_MS：书籍信息可能比页数据晚到，等不到就只用书名和正文。
//   4. 这本书以前分析过：记为适合，不发请求。点了"重新判断"的书不走这一步，一定问模型。
//   5. 发判断请求。
// 判断期间换了书，结果也存到被判断的那本书的记录里。
async function maybeJudge() {
  const book = state.book;
  if (!book || !book.key || !hasKey()) return;
  const key = book.key;
  if (!needsJudge(key) || state.judging.has(key) || state.judgeFailed.has(key)) return;

  const compare = chapterComparator(state.staticPages ? state.staticPages.byChapter : null);
  const segs = [];
  for (const ch of [...state.pages.keys()].sort(compare)) {
    const seg = segmentOf(ch);
    if (seg && seg.paragraphs.length > 0) segs.push(seg);
  }
  if (segs.length === 0) return;

  const info = state.bookInfo;
  if (!info) {
    const left = BOOK_INFO_WAIT_MS - (Date.now() - state.bookSince);
    if (left > 0) {
      clearTimeout(state.judgeTimer);
      state.judgeTimer = setTimeout(() => {
        state.judgeTimer = null;
        scheduleJudge();
      }, left);
      return;
    }
  }

  // 下面有异步等待，请求用的内容先在这里取好：等待期间可能换书，页数据和书籍信息就不是这本书的了
  const content = buildSuitabilityMessage({
    title: cleanTitle((info && info.title) || book.title),
    author: info && info.author,
    category: info && info.category,
    intro: info && info.intro,
    sample: pickSample(segs.map((seg) => ({ paragraphs: seg.paragraphs, pages: seg.diagnostics.pages }))),
  });
  // 以前分析过的书不发请求，也不显示"正在判断"。上次判断请求失败过的（retry）不走这一步：
  // 失败期间按适合处理、已经分析过，不能因此记成"以前分析过"（见 suitability.js 的 normalizeBookRecord）
  const before = state.books.get(key);
  if (!state.rejudge.has(key) && !(before && before.retry) && (await bookHasAnalysis(book))) {
    if (needsJudge(key)) {
      trace('judge', { phase: 'existing' });
      await saveBookRecord(key, { judge: { suitable: true, kind: '', reason: '这本书以前分析过', at: Date.now(), source: 'existing' } });
    }
    scheduleRefill();
    return;
  }
  // 上面有异步等待，这里要重新看一遍：期间用户可能手动设过，也可能已经有另一次进来发了请求
  if (!needsJudge(key) || state.judging.has(key)) return;

  state.judging.add(key);
  scheduleRender();
  try {
    let judge = null;
    const started = Date.now();
    trace('judge', { phase: 'request' });
    try {
      const resp = await client({
        messages: [
          { role: 'system', content: SUITABILITY_PROMPT },
          { role: 'user', content },
        ],
        maxTokens: JUDGE_MAX_TOKENS,
      });
      const parsed = parseModelJson(resp.content);
      if (!parsed.ok) throw new Error(`返回的内容无法解析（${parsed.error}）`);
      const v = validateSuitability(parsed.value);
      if (!v) throw new Error('返回的内容里没有合法的 suitable 字段');
      judge = { ...v, at: Date.now(), source: 'model' };
      // 只记适不适合和类型，不记模型给的理由
      trace('judge', { phase: 'done', suitable: v.suitable, kind: v.kind, ms: Date.now() - started });
    } catch (err) {
      const text = String(err && err.message ? err.message : err);
      trace('judge', { phase: 'fail', error: text, ms: Date.now() - started });
      state.judgeFailed.set(key, text);
      console.warn('[dra] 判断这本书适不适合逐段分析失败，这次打开期间按适合处理', text);
    }
    if (judge) {
      await saveBookRecord(key, { judge }); // 有了判断结果，retry 自动清掉
    } else {
      // 记下这本书上次判断失败了，下次打开时一定再问模型。写存储失败不影响这次按适合处理
      await saveBookRecord(key, { retry: true }).catch((err) => console.warn('[dra] 记录判断失败时出错', err));
    }
  } finally {
    state.judging.delete(key);
    state.rejudge.delete(key);
    scheduleRefill();
    scheduleRender();
  }
}

// ---------- 调试日志：翻页和就绪 ----------
// 翻页：可见页集合变了、而且不为空。记下翻到时可见页上的正文段落分析好了没有（visibleStatus）。
// 没分析好的，之后每次渲染（分析结果写入、页数据到达都会触发渲染）检查一次，可见页上没有待分析的段落了就记一条"就绪"，
// 带上距离翻页的毫秒数。再翻页时，上一次还没就绪的就是"没等到就又翻走了"，flipStats 从事件的先后看得出来。

// 可见页上的正文段落分析得怎么样，用内存里已有的数据算，不读存储。返回
// { known, reason, chapters, paragraphs, pending, queued, blocked }（后四项见 trace.js 的 visibleProgress，多章相加）：
//   known 为 false 表示算不出来：reason 是 pages（可见页所在的章或可见页自己的页数据还没到）或 session
//   （这一章的分析记录还没从存储载入，这时顺便触发载入，载入后会渲染）。
// 用 analyzer.peek 取分析记录，不用 viewSession：后者没载入时给的是空记录，所有段落都会显得没分析。
function visibleStatus(visible) {
  const analyzer = currentAnalyzer();
  const chapters = chaptersOfPages(visible);
  const out = { known: true, reason: null, chapters, paragraphs: 0, pending: 0, queued: 0, blocked: 0 };
  if (!analyzer || chapters.length === 0) return { ...out, known: false, reason: 'pages' };
  for (const ch of chapters) {
    const ids = visible.filter((id) => {
      const o = pageOrder(id);
      return o && o.section === ch;
    });
    const loaded = state.pages.get(ch);
    const seg = segmentOf(ch);
    if (!seg || !loaded || ids.some((id) => !loaded.has(id))) return { ...out, known: false, reason: 'pages' };
    const session = analyzer.peek(ch);
    if (!session) {
      ensureSession(ch);
      return { ...out, known: false, reason: 'session' };
    }
    const open = selectCandidates(session, seg.paragraphs, { includeTrailing: true });
    const send = selectCandidates(session, seg.paragraphs, { includeTrailing: false });
    const p = visibleProgress(seg.paragraphs, open, send, analyzer.getQueued(ch), ids);
    out.paragraphs += p.paragraphs;
    out.pending += p.pending;
    out.queued += p.queued;
    out.blocked += p.blocked;
  }
  return out;
}

// first 为 true 表示翻页之前不知道阅读位置（打开侧边栏或换书之后的第一个位置），不是读者翻页，统计时不算。
function recordFlip(first) {
  const visible = state.position.visiblePageIds;
  if (visible.length === 0 || !state.book) return;
  safely(() => {
    const st = visibleStatus(visible);
    const seq = ++state.flipSeq;
    const ready = st.known && st.pending === 0;
    trace('flip', {
      seq,
      first,
      chapters: st.chapters,
      pageIds: [...visible],
      known: st.known,
      reason: st.reason,
      ready,
      paragraphs: st.paragraphs,
      pending: st.pending,
      queued: st.queued,
      blocked: st.blocked,
      previousReady: !state.flipWatch,
    });
    state.flipWatch = ready || first ? null : { seq, at: Date.now(), key: visible.join('|') };
  });
}

// 每次渲染时调用，只有存在没就绪的翻页时才算。现在的可见页必须还是翻页时的可见页：
// 位置被清空（比如换书）时没有可见页，算出来的待分析数是 0，不能当成就绪。
function checkFlipReady() {
  const watch = state.flipWatch;
  if (!watch) return;
  const visible = state.position.visiblePageIds;
  if (visible.length === 0 || visible.join('|') !== watch.key) return;
  safely(() => {
    const st = visibleStatus(visible);
    if (!st.known || st.pending > 0) return;
    trace('ready', { seq: watch.seq, ms: Date.now() - watch.at, chapters: st.chapters });
    state.flipWatch = null;
  });
}

function setPosition(pos) {
  const prev = currentChapter();
  const prevVisible = state.position.visiblePageIds;
  const prevKey = prevVisible.join('|');
  state.position = { chapterId: pos.chapterId || null, visiblePageIds: pos.visiblePageIds || [] };
  if (state.position.visiblePageIds.join('|') !== prevKey) {
    state.ui.scrollToVisible = true;
    recordFlip(prevVisible.length === 0);
  }
  const now = currentChapter();
  // 离开一章时，只有离开前停在这一章的末尾才收尾：把它已加载的剩余段落（含可能没加载完的最后一段）分析掉，
  // 最后一节当作已结束去选重点。从目录跳走、翻目录浏览时不在章末，那一章没读的内容不提前分析，
  // 以后回到这一章时，补齐式分析照常处理。判断见 points.js 的 leftChapterAtEnd。
  if (
    prev &&
    now &&
    prev !== now &&
    canAuto() &&
    leftChapterAtEnd({
      chapterId: prev,
      pagesByChapter: pagesByChapterMap(),
      prevVisiblePageIds: prevVisible,
      visiblePageIds: state.position.visiblePageIds,
    })
  ) {
    runAnalyze(prev, true).catch((err) => console.error('[dra] 章节切换时分析出错', err));
  }
  markSeen();
}

// 重新找标签页的原因，写进"拿不到快照"的调试日志，看得出是什么事件让侧边栏去找的
const REFRESH_REASONS = {
  init: '打开侧边栏',
  activated: '切换标签页',
  updated: '页面加载完成或网址变了',
  message: '本窗口的阅读页发来消息，但侧边栏没绑在它上面',
  replaced: 'Chrome 替换了已绑定的标签页',
  visible: '侧边栏重新可见',
};

async function requestSnapshot(reason) {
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
    // 快照里没有页码表时保留已有的：内容脚本收到表之后就会发消息过来，快照的回复可能比那条消息早，不能拿旧的覆盖新的
    if (snap.staticPages != null) setStaticPages(snap.staticPages);
    // 书籍信息同理：快照里没有时保留已有的
    if (snap.bookInfo != null) setBookInfo(snap.bookInfo);
    // 先设位置再合并页：setPosition 比较的是"上一次所在章节"，合并页会改写 lastChapter
    if (snap.position && snap.position.chapterId) setPosition(snap.position);
    tracePages(mergePages(snap.pages).details, 'snapshot');
    markSeenSoon(); // setPosition 时页数据还没合并进来，这里补记一次
    scheduleRefill();
    scheduleJudge();
  } catch (err) {
    // 拿不到快照：标签页换成了别的站点，或内容脚本没有加载。丢掉旧页面的数据，免得界面上还显示上一本书。
    // 日志里不写网址和标签页 id，只写是不是得到的页面和错误文字；触发原因放在 tally 里，
    // 连续失败时不管原因是否相同都合并成一条，按原因分别计数（见 trace.js）。
    const dedao = isDedao(state.tab.url);
    trace('action', {
      name: '拿不到快照',
      detail: `${dedao ? '得到的页面，但没有插件脚本' : '不是得到的页面'}；${err && err.message ? err.message : err}`,
      tally: REFRESH_REASONS[reason] || reason || '-',
    });
    state.book = null;
    resetBookData();
    state.contentOk = false;
    state.hint = dedao ? '请刷新阅读页（插件装好之前打开的页面没有加载插件脚本）' : '请打开得到电子书阅读页';
  }
}

// 侧边栏所在窗口的 id，打开时取一次。侧边栏是点插件图标打开的，打开的那一刻这个窗口就是用户正在用的窗口，
// 所以取一次之后不再变；拿不到时留 null，找标签页退回 currentWindow（见 panel-tab.js）。
let windowReady = null;
function loadOwnWindow() {
  if (!windowReady) {
    windowReady = chrome.windows
      .getCurrent()
      .then((win) => {
        state.windowId = win && Number.isInteger(win.id) ? win.id : null;
      })
      .catch((err) => {
        console.warn('[dra] 拿不到侧边栏所在的窗口', err);
        state.windowId = null;
      });
  }
  return windowReady;
}

async function bindActiveTab(reason) {
  await loadOwnWindow();
  const [tab] = await chrome.tabs.query(activeTabQuery(state.windowId));
  const id = tab ? tab.id : null;
  if (id !== state.tab.id) {
    state.book = null;
    resetBookData();
  }
  state.tab = { id, url: (tab && tab.url) || '' };
  await requestSnapshot(reason);
  scheduleRender();
}

// 重新找侧边栏所在窗口的当前标签页，并要一次快照。几个事件可能同时触发，这里串行执行：
// 找的过程中又来的请求不并发执行，等这一次结束后再找一次（只记最后一次的原因），
// 免得前一次的快照晚到、套在后一次找到的标签页上。
// 返回正在执行的那一轮：进行中又来的调用拿到的也是它，等补找的那一次也做完才结束，
// 所以等它的调用方（比如初始化）都能等到绑好、快照到了再往下走。不会失败，出错只打日志。
let tabRefreshRun = null;
let tabRefreshNext = null;
function refreshTab(reason) {
  if (tabRefreshRun) {
    tabRefreshNext = reason || '-';
    return tabRefreshRun;
  }
  tabRefreshRun = (async () => {
    let current = reason || '-';
    try {
      while (current) {
        tabRefreshNext = null;
        try {
          await bindActiveTab(current);
        } catch (err) {
          console.error('[dra] 找当前标签页出错', err);
        }
        current = tabRefreshNext;
      }
    } finally {
      tabRefreshRun = null;
    }
  })();
  return tabRefreshRun;
}

function onRuntimeMessage(msg, sender) {
  if (!msg || !sender || !sender.tab) return;
  if (sender.tab.id !== state.tab.id) {
    // 本窗口的当前标签页发来消息，侧边栏却没绑在它上面：重新找一次。别的窗口、后台标签页发来的消息照旧不理。
    if (shouldRebindOnMessage(sender.tab, state.tab.id, state.windowId)) refreshTab('message');
    return;
  }
  if (msg.type === MSG.PAGES) {
    state.contentOk = true;
    state.hint = '';
    applyBook(msg.book);
    const { touched, details } = mergePages(msg.pages);
    tracePages(details, 'message');
    // 位置消息可能比页数据先到：新到的页属于可见页所在的章时，补记一次看过的段落
    if (chaptersOfPages(state.position.visiblePageIds).some((ch) => touched.has(ch))) markSeenSoon();
    scheduleRefill();
    scheduleJudge();
    scheduleRender();
  } else if (msg.type === MSG.POSITION) {
    applyBook(msg.book);
    setPosition({ chapterId: msg.chapterId, visiblePageIds: msg.visiblePageIds });
    scheduleRefill(); // 翻页了：当前屏后面的余量变了
    scheduleRender();
  } else if (msg.type === MSG.STATIC_PAGES) {
    applyBook(msg.book); // 先对书：换了书会清掉旧书的页码表，再记新书的
    setStaticPages(msg.pages);
    scheduleRender();
  } else if (msg.type === MSG.BOOK_INFO) {
    applyBook(msg.book); // 先对书：换了书会清掉旧书的书籍信息，再记新书的
    setBookInfo(msg.info);
    scheduleJudge();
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

// 整本书的术语缓存还没读进内存时，异步读一次，读回后重新渲染。
function ensureTerms() {
  const analyzer = currentAnalyzer();
  if (!analyzer || state.termsRequested.has(analyzer.bookKey)) return;
  state.termsRequested.add(analyzer.bookKey);
  analyzer
    .loadTerms()
    .catch((err) => console.error('[dra] 读取术语缓存失败', err))
    .finally(() => scheduleRender());
}

function render() {
  const ch = currentChapter();
  ensureSession(ch);
  ensureTerms();
  checkFlipReady();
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
  renderProgress(analyzed, pending, running);
  renderSectionTop(ch, seg, session, analyzer);
  renderBookJudge();

  const notes = [];
  if (state.contentOk === false && state.hint) notes.push(state.hint);
  else if (state.contentOk && pageCount === 0) notes.push('还没有读到正文页块，请打开电子书阅读页并翻页。');
  if (!hasKey()) notes.push('请先在设置里填 API key（分段预览不需要 key，在设置页的"调试信息"里可以直接看）。');
  if (ch && state.errors.get(ch)) notes.push(`分析出错：${state.errors.get(ch)}`);
  if (state.ui.checklistError) notes.push(`生成清单失败：${state.ui.checklistError}`);
  const notice = $('notice');
  notice.hidden = notes.length === 0;
  notice.replaceChildren(...notes.map((n) => h('div', { text: n })));

  const canRun = Boolean(seg && seg.paragraphs.length && hasKey() && !running && !state.ui.checklistBusy);
  $('btn-analyze').disabled = !canRun;
  $('btn-checklist').disabled = !canRun;
  $('btn-checklist').textContent = state.ui.checklistBusy ? '生成中…' : '生成本章清单';
  // "自动分析"改的是当前这本书。记录还没读出来时先禁用：这时改了，读出来的旧值会盖掉它
  $('chk-auto').checked = bookAutoState() === true;
  $('chk-auto').disabled = !state.book || !state.books.has(state.book.key);
  $('chk-highlight').checked = Boolean(state.settings.highlight);
  $('chk-legend').checked = state.settings.legend !== false;
}

// 分析进度条：这一章已加载的正文段落里，有结果的算已分析，待分析的是 selectCandidates 选出来的。
// 页面里的节点是静态的，这里只改宽度、文字和 active 类：render 在每次存储写入和请求状态变化时都会跑，
// 如果每次重建节点，进度条上的动画会反复从头开始。
// 进度条只在需要的时候出现：
//   分析中：  有请求在途，显示"分析中 62%（58/94 段）"，进度条上有来回移动的动画
//   空闲，还有待分析（比如没开自动分析）：显示"已分析 62%"，不加动画
//   空闲，没有待分析：隐藏（分析完成之后不再占位置）
// 本章还没有可分析的段落（total 为 0）时同样隐藏。
function renderProgress(analyzed, pending, running) {
  const box = $('progress');
  const total = analyzed + pending;
  const visible = total > 0 && (running || pending > 0);
  box.hidden = !visible;
  if (!visible) return;
  const pct = Math.round((analyzed / total) * 100);
  const text = running ? `分析中 ${pct}%（${analyzed}/${total} 段）` : `已分析 ${pct}%`;
  $('progress-fill').style.width = `${pct}%`;
  $('progress-text').textContent = text;
  $('progress-bar').classList.toggle('active', running);
}

// "本节重点"：当前阅读位置所在的小节，也就是可见页上第一个正文段落所属的小节。
// 状态由 sections.js 的 sectionTopStatus 判断。侧边栏不知道这一章是否读完，所以最后一节要等章节切换之后才算结束。
function sectionTopText(st) {
  if (st.kind === 'marked') return `本节重点：已标出 ${st.count} 句`;
  if (st.kind === 'none') return '本节没有明确的重点句';
  if (st.kind === 'requesting') return '本节重点：分析中…';
  if (st.kind === 'waiting') return `本节重点：等待分析 ${st.pct}%`;
  if (st.kind === 'ready') return '本节重点：等待选取';
  return `本节重点：等本节结尾加载（已分析 ${st.pct}%）`;
}

function renderSectionTop(ch, seg, session, analyzer) {
  const el = $('section-top');
  let st = null;
  if (seg && analyzer) {
    const visible = new Set(state.position.visiblePageIds);
    // 模型认出的小标题不属于任何小节，跳过它，取它后面的第一个正文段落，否则"本节重点"这一行会消失
    const first = seg.paragraphs.find(
      (p) => p.kind === 'text' && !isHeadingResult(session, p) && p.pageIds.some((id) => visible.has(id)),
    );
    if (first) {
      st = sectionTopStatus(seg.paragraphs, first.id, {
        results: session.results,
        failures: session.failures,
        maxFailures: ANALYZE.maxFailures,
        sectionTops: session.sectionTops,
        inflight: analyzer.getInflightSections(ch),
        maxChars: ANALYZE.sectionMaxChars,
      });
    }
  }
  el.hidden = !st;
  el.textContent = st ? sectionTopText(st) : '';
}

// 判断提示：正在判断，或者判断为不适合逐段分析（带"仍然分析"按钮，用户手动设过之后不再显示）；其他情况隐藏。
// 文字和按钮是 init 里建好的固定节点，这里只改文字和显示，不重建：render 很频繁，重建按钮会让正在点的一次点击落空。
// 文字里有模型给的类型和理由，只用 textContent。
function renderBookJudge() {
  const book = state.book;
  const record = book ? state.books.get(book.key) : null;
  let text = '';
  let button = false;
  if (book && state.judging.has(book.key)) {
    text = '正在判断这本书适不适合逐段分析…';
  } else if (record && record.auto === null && record.judge && record.judge.suitable === false) {
    const { kind, reason } = record.judge;
    const head = kind ? `判断为${kind}，不适合逐段分析` : '判断为不适合逐段分析的书';
    text = reason ? `${head}：${reason}` : head;
    button = true;
  }
  $('book-judge').hidden = !text;
  judgeTextEl.textContent = text;
  judgeButtonEl.hidden = !button;
}

function renderTabs() {
  for (const btn of $('tabs').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.tab === state.ui.tab);
  }
}

// force 为 false 时不重画设置页，免得用户正在输入的内容被冲掉；
// 但设置页里的"缓存"一节和展开着的调试信息，仍然只刷新它们自己那一块（refreshCache、refreshDebug）。
function renderPanel(force) {
  const panel = $('panel');
  const tab = state.ui.tab;
  if (tab === 'settings' && !force) {
    refreshDebug();
    refreshCache();
    return;
  }
  const scrollTop = panel.scrollTop;
  const ch = currentChapter();
  let nodes;
  if (tab === 'paragraphs') nodes = paragraphsView(ch);
  else if (tab === 'points') nodes = pointsView(ch);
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

// 这个正文段落的分析结果是不是 heading（模型认出来的小标题）。
function isHeadingResult(session, p) {
  return p.kind === 'text' && Object.hasOwn(session.results, p.id) && session.results[p.id].label === 'heading';
}

// 当前配色方案的 id。设置里没有或未知的值按默认方案算。
function currentScheme() {
  return LS.resolveScheme(state.settings.lineScheme);
}

// 当前的划线比例。设置里没有或不合法的值按默认比例处理。
function currentRatio() {
  return MS.resolveRatio(state.settings.markRatio);
}

// 一个划线类型的文字，用 CSS 下划线画出和正文一样的颜色和线型。
// 颜色和线型取自当前配色方案（solid、wavy、dashed 正好是 text-decoration-style 的取值），粗细在 .mark 里。
// level 为 3 的重点句用方案里 top 的颜色。
function markSpan(type, text, level) {
  const st = LS.typeStyle(currentScheme(), type, level);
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
    nodes.push(markSpan(k.type, k.text, k.level));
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
    // 图例：三种类型各配名称，再加"重点"（3 级的重点句，用单独的颜色），画法和段落卡片里的划线句一样
    h('div', { class: 'legend' }, [...MARK_TYPE_IDS.map((id) => markSpan(id, MARK_TYPES[id].name)), markSpan('claim', TOP_NAME, 3)]),
  );

  // 卡片里的划线句只显示按划线比例选中的，和正文上画出来的一致；候选全部显示的话，会比正文上画出来的多
  const selected = MS.selectSpans(session.results, currentRatio());
  const locOf = locatorFor(session, seg); // 每次渲染只建一次
  // 跳过理由里的段落 id 显示成页码：是这一章的段落（有结果，或在当前分段里）但没有位置的，显示"前文"；不是这一章的 id 保持原样
  const segIds = new Set(seg.paragraphs.map((q) => q.id));
  const isKnownId = (id) => Object.hasOwn(session.results, id) || segIds.has(id);
  const cards = [];
  for (const p of seg.paragraphs) {
    const onVisiblePage = p.pageIds.some((id) => visible.has(id));
    if (state.ui.onlyCurrent && !onVisiblePage) continue;

    // 分段时认出的小标题，和模型分析后标成 heading 的正文段落（字号和正文一样的小标题），都画成标题卡片：
    // 只显示文字，不显示色块、概括、可跳过这些。
    // 练习题（label 为 exercise）不在这里：它是正文段落，按下面的普通卡片显示，色块是"练习题"，
    // 校验时 skippable 已经强制为 false，所以不会出现"可跳过"。
    if (p.kind === 'heading' || isHeadingResult(session, p)) {
      cards.push(h('div', { class: 'card heading' + (onVisiblePage ? ' visible' : ''), text: p.text }));
      continue;
    }

    const status = statusOf(session, p, inflight);
    const result = status === 'done' ? session.results[p.id] : null;
    const label = result ? LABELS[result.label] : null;
    const snippet = p.text.length > 24 ? p.text.slice(0, 24) + '…' : p.text;
    const loc = locOf(p.id);
    const row = h('div', { class: 'row' });
    if (label) row.append(h('span', { class: 'chip', bg: label.color, text: label.name }));
    if (result && result.skippable) row.append(h('span', { class: 'chip skip', text: '可跳过' }));
    if (status === 'pending') row.append(h('span', { class: 'chip pending', text: '未分析' }));
    if (status === 'running') row.append(h('span', { class: 'chip pending', text: '分析中' }));
    if (status === 'failed') row.append(h('span', { class: 'chip failed', text: '失败' }));
    if (p.partialStart) row.append(h('span', { class: 'chip partial', text: '段首未加载全' }));

    // 划线句原文：已分析且 marks 非空时显示，每句按类型画线，多句之间用省略号连接
    const keys = keySentences(p, result ? { ...result, spans: selected[p.id] || [] } : result);
    const card = h(
      'div',
      {
        class: 'card' + (onVisiblePage ? ' visible' : '') + (result && result.skippable ? ' skippable' : ''),
      },
      row,
      result && result.summary ? h('div', { class: 'summary', text: result.summary }) : null,
      keys.length ? h('div', { class: 'keyline' }, keyLineNodes(keys)) : null,
      result && result.skippable && result.reason
        ? h('div', { class: 'reason', text: `跳过理由：${reasonWithPages(result.reason, locOf, isKnownId)}` })
        : null,
      // 开头是阅读器的全书页码和页内第几段，如 p212-2；没有位置（没读到页码表、段首没加载全等）时只显示片段。
      // 原始段落 id 放在 title 里，悬停可见，调试用。
      h('div', { class: 'snippet', title: p.id, text: loc ? `${formatLocation(loc)} · ${snippet}` : snippet }),
    );
    if (label) card.style.borderLeftColor = label.color;
    cards.push(card);
  }
  if (cards.length === 0) cards.push(h('div', { class: 'empty', text: '当前页没有段落。' }));
  return [toolbar, ...cards];
}

// 要点页的范围。手动生成清单后的临时范围优先；设置里没有或未知的值按默认处理。
function currentPointsScope() {
  if (POINTS_SCOPE_IDS.includes(state.ui.scopeOverride)) return state.ui.scopeOverride;
  const v = state.settings.pointsScope;
  return POINTS_SCOPE_IDS.includes(v) ? v : DEFAULT_SETTINGS.pointsScope;
}

function scopeSwitch(scope) {
  return h(
    'div',
    { class: 'scope' },
    POINTS_SCOPE_IDS.map((id) =>
      h('button', {
        type: 'button',
        class: id === scope ? 'active' : null,
        text: POINTS_SCOPES[id].name,
        onclick: () => {
          state.ui.scopeOverride = null;
          if (state.settings.pointsScope !== id) {
            saveSettings({ pointsScope: id }).catch((e) => console.error('[dra] 保存设置出错', e));
          }
          renderPanel(true); // saveSettings 同步改了内存里的设置，直接重画
        },
      }),
    ),
  );
}

// 一条要点。entry 是 refAdder 算出来的 { point, ids, ref, refHint }，ref 是出处文字（如 p212-2 等 3 处），没有时不显示；
// refHint 是第一处位置的说明，悬停在出处上时显示，没有位置时没有。
function pointItem(entry) {
  return h('li', null, entry.point, entry.ref ? h('span', { class: 'pid', text: entry.ref, title: entry.refHint || null }) : null);
}

// 要点列表：按提及次数（ids 去重后的个数）从多到少排，次数相同的保持原来的先后。
function pointList(entries) {
  return h('ul', { class: 'list' }, sortByMentions(entries).map(pointItem));
}

function termsSection(texts) {
  const analyzer = currentAnalyzer();
  const terms = analyzer ? termsInText(analyzer.terms(), texts.join('\n')) : [];
  return [
    h('h3', { text: '术语' }),
    terms.length
      ? h('ul', { class: 'list' }, terms.map((t) => h('li', { class: 'term' }, h('b', { text: t.term }), `：${t.explain}`)))
      : h('div', { class: 'empty', text: '这个范围里没有已解释的术语。' }),
  ];
}

// 折叠块。open 状态记在 state.ui 里：render 每次都重建 DOM，不记的话用户展开后一刷新又收起来。
// cls 是 details 的 class，默认是 fold（要点页和调试信息的样式）；传 null 就是不带 class 的普通 details。
function foldBlock(title, openKey, children, cls = 'fold') {
  return h(
    'details',
    {
      class: cls,
      open: state.ui[openKey],
      ontoggle: (e) => {
        state.ui[openKey] = e.target.open;
      },
    },
    h('summary', { text: title }),
    children,
  );
}

// 本屏、本屏 + 上屏：范围内每一章，取 ids 落在范围内段落的要点；横跨两章时先收集前一章的。
// 显示时整个列表按提及次数排序（pointList），两章的要点会交错，只有次数相同的才保持前一章在前；
// 每个要点的出处是收集时按它所属那一章算好的，所以交错之后页码仍然对得上各自的章。
function screenPointsNodes(scope) {
  const analyzer = currentAnalyzer();
  if (!analyzer) return [h('div', { class: 'empty', text: '还没有读到页面。' })];
  const perChapter = new Map(); // chapterId -> 这一章里参与的页 id 集合
  for (const id of screenScope(scope, state.position.visiblePageIds, pagesByChapterMap())) {
    const o = pageOrder(id);
    if (!o) continue;
    if (!perChapter.has(o.section)) perChapter.set(o.section, new Set());
    perChapter.get(o.section).add(id);
  }
  const points = [];
  const texts = [];
  let analyzed = false;
  for (const ch of [...perChapter.keys()].sort(compareChapters)) {
    ensureSession(ch);
    const seg = segmentOf(ch);
    if (!seg) continue;
    const paras = paragraphsOnPages(seg.paragraphs, perChapter.get(ch)).filter((p) => p.kind === 'text');
    for (const p of paras) texts.push(p.text);
    const session = analyzer.peek(ch);
    if (!session) continue;
    if (paras.some((p) => session.results[p.id])) analyzed = true;
    // 出处在收集时就按这一章自己的页码表项算好：页内第几段是按章数的，横跨两章时不能混用
    const starts = startsOf(session, seg);
    const withRefs = refAdder(session, seg, starts);
    points.push(...withRefs(pointsForParagraphs(session.keyPoints, new Set(paras.map((p) => p.id)), starts)));
  }
  return [
    h('h3', { text: '要点' }),
    points.length
      ? pointList(points)
      : h('div', { class: 'empty', text: analyzed ? '这一屏还没有要点' : '还没分析到这里' }),
    ...termsSection(texts),
  ];
}

// 本章：有手动生成的清单时，显示清单，加上清单之后记下的要点，以及这一章看过的全部要点；
// 没有清单时，直接列出这一章看过的全部要点。
function chapterPointsNodes(ch) {
  if (!ch || !state.book) return [h('div', { class: 'empty', text: '还没有读到页面。' })];
  ensureSession(ch);
  const session = viewSession(ch);
  const seg = segmentOf(ch);
  const entry = seenEntry(state.book.key, ch);
  ensureSeen(entry);
  const seen = seenPointsOf(session, seg, entry);
  const summary = latestSummary(session);
  const withRefs = refAdder(session, seg); // 这一章只建一次，下面几个列表共用

  const out = [];
  if (summary) {
    const uncovered = uncoveredPoints(seen, summary);
    out.push(h('h3', { text: '本章清单' }));
    if (summary.overview) out.push(h('div', { text: summary.overview }));
    out.push(pointList(withRefs(summary.points)));
    // 清单之后记下的要点默认折叠，条数写在标题里
    if (uncovered.length > 0) out.push(foldBlock(`之后记下的（${uncovered.length} 条）`, 'uncoveredOpen', pointList(withRefs(uncovered))));
    if (seen.length > 0) out.push(foldBlock(`阅读中记下的全部（${seen.length} 条）`, 'allPointsOpen', pointList(withRefs(seen))));
  } else {
    out.push(h('h3', { text: '要点' }));
    out.push(seen.length ? pointList(withRefs(seen)) : h('div', { class: 'empty', text: '还没有要点' }));
  }

  const texts = seg ? seg.paragraphs.filter((p) => p.kind === 'text' && entry.ids.has(p.id)).map((p) => p.text) : [];
  out.push(...termsSection(texts));
  return out;
}

function pointsView(ch) {
  const scope = currentPointsScope();
  return [scopeSwitch(scope), ...(scope === 'chapter' ? chapterPointsNodes(ch) : screenPointsNodes(scope))];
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

// 补齐判断的结果，对应 refill.js 里 refillDecision 的 reason
const REFILL_REASONS = {
  visible: '当前屏有没分析的段落',
  short: '余量不够，补齐',
  force: '手动触发',
  wait: '余量够，等待',
  idle: '没有要分析的',
  'no-position': '还不知道阅读位置',
};

function refillText(r) {
  if (!r) return '还没有判断过补齐';
  // 余量折成屏数，保留一位小数；还不知道阅读位置时 screen 为 0
  const screens = r.screen > 0 ? Math.round((r.leadPages / r.screen) * 10) / 10 : 0;
  return (
    `后文余量：当前屏后面已加载 ${r.ahead} 页，从当前屏往后连续分析好 ${r.leadPages} 页（${screens} 屏，${r.leadChars} 字），` +
    `少于 ${r.targetScreens} 屏或 ${r.targetChars} 字时补齐（一屏 ${r.screen} 页）` +
    (r.holding ? '；最后一页留作下一批的后文' : '') +
    `。上次判断（${fmtTime(r.at)}）：${REFILL_REASONS[r.reason] || r.reason}`
  );
}

// 调试信息里的"书籍信息"：内容脚本从阅读器里读到的作者、得到的分类、简介字数。读不到时多半是阅读器改版了。
function bookInfoText() {
  const info = state.bookInfo;
  if (!info) return '书籍信息：没有读到阅读器的书籍信息';
  return `书籍信息：作者 ${info.author || '-'}，得到的分类 ${info.category || '-'}，简介 ${Array.from(info.intro).length} 字`;
}

// 调试信息里的"书籍判断"：判断结果、来源、时间，没有结果时说明是什么状态，最后写自动分析现在按什么来。
function judgeText() {
  const book = state.book;
  if (!book) return '书籍判断：没有书';
  const record = state.books.get(book.key);
  let status;
  if (!record) {
    status = '这本书的记录还没读出来';
  } else if (state.judging.has(book.key)) {
    status = '正在判断';
  } else if (record.judge) {
    const j = record.judge;
    const detail = [j.kind, j.reason].filter(Boolean).join('：');
    const source = j.source === 'existing' ? '以前分析过' : '模型判断';
    status = `${j.suitable ? '适合' : '不适合'}${detail ? `（${detail}）` : ''}，来源：${source}，时间：${j.at ? fmtTime(j.at) : '-'}`;
  } else if (state.judgeFailed.has(book.key)) {
    status = `判断失败（${state.judgeFailed.get(book.key)}），这次打开侧边栏期间按适合处理`;
  } else {
    status = '还没判断';
  }
  let basis = '按判断';
  if (record && record.auto === true) basis = '手动打开';
  else if (record && record.auto === false) basis = '手动关闭';
  else if (state.settings.autoAnalyze !== true) basis = '全局设置关闭';
  return `书籍判断：${status}。自动分析现在按：${basis}`;
}

// ---------- 调试日志：复制和清空 ----------

// 复制失败时显示整段日志的只读文本框，和两个按钮一样只建一次，调试信息每次刷新重建时放回去同一个节点：
// 渲染很频繁，按钮每次都重建的话，鼠标按下和抬起之间换了节点，这一次点击就落空了。
let traceAreaEl = null;
let traceButtons = null;

// 复制出来的文字开头的说明，每项一行。不写 API key 和 baseUrl，不写任何书里的正文。
function traceHeader(now) {
  const s = state.settings;
  const book = state.book;
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  const seg = ch ? segmentOf(ch) : null;
  const session = analyzer && ch ? analyzer.peek(ch) : null;
  let chapterLine = '当前章：没有';
  if (ch) {
    chapterLine = `当前章（${ch}）：分析记录还没载入`;
    if (seg && session) {
      const analyzed = seg.paragraphs.filter((p) => p.kind === 'text' && Object.hasOwn(session.results, p.id)).length;
      const pending = selectCandidates(session, seg.paragraphs, { includeTrailing: true }).length;
      chapterLine = `当前章（${ch}）：已分析 ${analyzed} 段，待分析 ${pending} 段（含半截结尾），本章累计请求 ${session.usage.requests} 次`;
    } else if (session) {
      chapterLine = `当前章（${ch}）：没有页数据，本章累计请求 ${session.usage.requests} 次`;
    }
  }
  const auto = bookAutoState();
  const visible = state.position.visiblePageIds;
  return [
    '眉批调试日志',
    `插件版本 ${chrome.runtime.getManifest().version}，提示词版本 ${PROMPT_VERSION}，复制时间 ${dateTimeText(now)}`,
    `服务商 ${s.provider}，模型 ${s.model}，temperature ${s.temperature}，每批字数上限 ${s.maxBatchChars}，划线比例 ${Math.round(currentRatio() * 100)}%`,
    `书名：${book ? book.title : '没有书'}，书 key：${book ? book.key : '-'}`,
    `绑定的标签页：${state.tab.id == null ? '没有' : isDedao(state.tab.url) ? '得到的页面' : '不是得到的页面'}，` +
      `内容脚本${state.contentOk === true ? '有响应' : state.contentOk === false ? '没有响应' : '还不知道'}，` +
      `侧边栏所在窗口${state.windowId != null ? '已确定，只跟这个窗口的当前标签页' : '没拿到，按 currentWindow 找当前标签页'}`,
    `当前可见页：${visible.length > 0 ? visible.join(', ') : '不知道'}`,
    `这本书自动分析：${auto === true ? '开' : auto === false ? '关' : '还不知道'}，canAuto：${canAuto() ? '是' : '否'}`,
    `补齐目标：${ANALYZE.leadScreens} 屏且 ${ANALYZE.leadChars} 字`,
    `最近一次补齐判断：${refillText(state.refill)}`,
    chapterLine,
    `日志从 ${clockText(traceLog.since())} 开始记，共 ${traceLog.list().length} 条，因超过上限丢掉 ${traceLog.dropped()} 条（最多保留最近 ${TRACE_MAX} 条）`,
  ];
}

function buildTraceText() {
  const now = Date.now();
  return formatTrace({ header: traceHeader(now), entries: traceLog.list(), now, secrets: [...knownKeys] });
}

// 调试信息最上面的"调试日志"：说明、两个按钮、复制结果，复制失败时再加一个装着整段日志的文本框。
// 结果文字和文本框的内容记在 state.ui 里，调试信息每次刷新都重建，不记的话一刷新就没了。
function traceBlock() {
  if (!traceButtons) {
    traceButtons = [
      h('button', { type: 'button', text: '复制调试日志', onclick: () => onCopyTrace().catch((e) => console.error('[dra]', e)) }),
      h('button', { type: 'button', text: '清空日志', onclick: onClearTrace }),
    ];
  }
  const nodes = [
    h('h3', { text: '调试日志' }),
    h('div', {
      class: 'note',
      text: `已记录 ${traceLog.list().length} 条（从 ${fmtTime(traceLog.since())} 起，最多保留最近 ${TRACE_MAX} 条）。先点清空，翻几页，再点复制，粘贴给 AI 检查。`,
    }),
    h('div', { class: 'btn-row' }, ...traceButtons),
  ];
  if (state.ui.traceMsg) nodes.push(h('div', { class: 'msg' + (state.ui.traceErr ? ' err' : ''), text: state.ui.traceMsg }));
  if (state.ui.traceText) {
    if (!traceAreaEl) traceAreaEl = h('textarea', { class: 'trace-text', readonly: true, rows: 8 });
    if (traceAreaEl.value !== state.ui.traceText) traceAreaEl.value = state.ui.traceText;
    nodes.push(traceAreaEl);
  }
  return nodes;
}

// 复制按钮和清空按钮和导出样本一样，只刷新调试信息那一块（refreshDebug），不调用 renderPanel(true)。
async function onCopyTrace() {
  const text = buildTraceText();
  const count = traceLog.list().length;
  try {
    await navigator.clipboard.writeText(text);
    state.ui.traceErr = false;
    state.ui.traceMsg = `已复制 ${count} 条日志，共 ${text.length} 字`;
    state.ui.traceText = '';
    refreshDebug();
  } catch (err) {
    state.ui.traceErr = true;
    state.ui.traceMsg = `复制失败，请在下面的框里全选后手动复制（${String(err && err.message ? err.message : err)}）`;
    state.ui.traceText = text;
    refreshDebug();
    // 文本框出现后直接选中全部，用户只要按复制快捷键
    if (traceAreaEl && traceAreaEl.isConnected) {
      traceAreaEl.focus();
      traceAreaEl.select();
    }
  }
}

function onClearTrace() {
  traceLog.clear();
  state.flipWatch = null;
  state.refillSig = '';
  state.ui.traceErr = false;
  state.ui.traceMsg = '已清空日志';
  state.ui.traceText = '';
  refreshDebug();
}

function debugView(ch) {
  const out = [...traceBlock()];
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
  // 阅读器的全书页码表：N 应该和阅读器页脚的总页数一致
  out.push(
    h('div', {
      class: 'msg',
      text: state.staticPages ? `页码表：${state.staticPages.count} 页` : '没有读到阅读器的页码表，要点和段落不显示页码',
    }),
  );
  out.push(h('div', { class: 'msg', text: refillText(state.refill) }));
  out.push(h('div', { class: 'msg', text: bookInfoText() }));
  out.push(h('div', { class: 'msg', text: judgeText() }));
  out.push(
    h(
      'div',
      { class: 'btn-row' },
      h('button', {
        type: 'button',
        text: '重新判断',
        disabled: !book || state.judging.has(book.key),
        onclick: () => onRejudge().catch((e) => console.error('[dra]', e)),
      }),
    ),
  );

  const seg = ch ? segmentOf(ch) : null;
  const session = viewSession(ch);

  out.push(h('h3', { text: '本章累计 usage' }));
  const u = session.usage;
  const total = u.promptHit + u.promptMiss;
  // 费用按当前服务商和模型的价格估算（本章累计里如果换过服务商，全部按现在的价格算）；表里没有这个模型时不估算
  const provider = resolveProvider(state.settings.provider);
  const price = priceOf(provider, state.settings.model);
  const cost = price ? (u.promptMiss * price.miss + u.promptHit * price.hit + u.completion * price.out) / 1e6 : null;
  out.push(
    h('div', {
      class: 'msg',
      text:
        `请求 ${u.requests} 次 · 输入命中 ${u.promptHit} / 未命中 ${u.promptMiss}` +
        `（命中率 ${total ? Math.round((u.promptHit / total) * 100) : 0}%） · 输出 ${u.completion}` +
        (cost === null ? '' : ` · ${PROVIDERS[provider].priceNote}估算约 ${price.currency}${cost.toFixed(4)}`),
    }),
  );

  const stat = summarizeResults(session.results);
  const byLabel = Object.keys(LABELS)
    .map((id) => `${LABELS[id].name} ${stat.byLabel[id]}`)
    .join(' · ');
  const byMark = MARK_TYPE_IDS.map((id) => `${MARK_TYPES[id].name} ${stat.byMark[id]}`).join(' · ');
  const byLevel = `3 级（${TOP_NAME}）${stat.byLevel[3]} · 2 级 ${stat.byLevel[2]} · 1 级 ${stat.byLevel[1]}`;
  // 候选划线占比：模型给出的全部划线句，按字数算。
  const ratio = stat.ratio == null ? '-' : `${(stat.ratio * 100).toFixed(1)}%（候选 ${stat.keyChars} 字 / 正文 ${stat.chars} 字）`;
  // 实际划线占比：按当前划线比例选句之后画出来的，按字节算（选句的预算也是字节），所以和上面的字数占比不是同一个量。
  const setRatio = currentRatio();
  const measured = MS.measureSpans(session.results, MS.selectSpans(session.results, setRatio));
  const actual =
    measured.ratio == null
      ? '-'
      : `${(measured.ratio * 100).toFixed(1)}%（设定 ${Math.round(setRatio * 100)}%，划线 ${measured.spanBytes} 字节 / 正文 ${measured.totalBytes} 字节）`;
  // 小节重点：处理过的小节数，和真正标成 3 级的句数
  const tops = Object.values(session.sectionTops || {});
  const topStat = `已处理 ${tops.length} 节，标出 ${tops.reduce((n, t) => n + (Array.isArray(t.picks) ? t.picks.length : 0), 0)} 句`;
  out.push(
    h('div', {
      class: 'msg',
      text:
        `已分析 ${stat.analyzed} 段 · ${byLabel} · 可跳过 ${stat.skippable} 段 · 候选划线句 ${byMark} · 各级候选 ${byLevel}` +
        ` · 小节重点 ${topStat} · 候选划线占比 ${ratio} · 实际划线占比 ${actual}`,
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
    ),
  );
  if (state.ui.exportMsg) out.push(h('div', { class: 'msg' + (state.ui.exportErr ? ' err' : ''), text: state.ui.exportMsg }));

  if (!seg) {
    out.push(h('div', { class: 'empty', text: '没有页数据。' }));
    return out;
  }

  // 三个明细默认收起，展开状态记在 state.ui 里，调试信息每次刷新重建时保持
  out.push(
    foldBlock(
      `页列表（${seg.diagnostics.pages.length} 页，共 ${seg.diagnostics.totalChars} 字，正文字号 ${seg.diagnostics.bodyFontSize ?? '-'}）`,
      'pagesOpen',
      [
        table(
          ['pageId', 'begin', 'idx', '字数', 'left', 'right', 'font'],
          seg.diagnostics.pages.map((p) => ({
            cells: [p.pageId, p.beginOffset, p.pageIndex, p.chars, p.leftMargin, p.rightEdge == null ? '' : Math.round(p.rightEdge), p.bodyFontSize],
          })),
        ),
        seg.diagnostics.images.length ? h('div', { class: 'note', text: `图片 ${seg.diagnostics.images.length} 张；页面不连续 ${seg.diagnostics.discontinuities.length} 处` }) : null,
      ],
      null,
    ),
  );

  out.push(
    foldBlock(
      `分段预览（${seg.paragraphs.length} 段）`,
      'segmentsOpen',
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
      null,
    ),
  );

  out.push(
    foldBlock(
      `批次日志（最近 ${session.batches.length} 条）`,
      'batchesOpen',
      table(
        ['时间', '类型', '耗时', '段', '字', '小节', '命中', '未命中', '输出', '结果'],
        [...session.batches].reverse().map((b) => ({
          bad: !b.ok,
          cells: [
            fmtTime(b.at),
            b.kind === 'checklist' ? '清单' : b.kind === 'section' ? '小节重点' : '批次',
            `${b.ms} ms`,
            b.paragraphs,
            b.contextChars > 0 ? `${b.chars}（后文 ${b.contextChars}）` : b.chars, // 后文：这一批后面附的参考原文，不分析
            Number.isFinite(b.sections) ? `${b.sections} 节 ${b.tops || 0} 句` : '', // 这次请求里列出了几节、应用了几句重点句
            b.usage ? b.usage.promptHit : '',
            b.usage ? b.usage.promptMiss : '',
            // 思考模型的输出里包含思考用掉的 token，大于 0 时单列出来
            b.usage ? (b.usage.reasoning > 0 ? `${b.usage.completion}（思考 ${b.usage.reasoning}）` : b.usage.completion) : '',
            b.ok ? (b.error ? `成功（${b.error}）` : '成功') : `失败：${b.error || ''}`,
          ],
        })),
        (r) => (r.bad ? 'bad' : null),
      ),
      null,
    ),
  );
  return out;
}

// 设置页里的调试信息：只刷新 debug-box 里的内容，不重画整个设置页，没保存的输入不会被冲掉。
// 调试信息收起、设置页没有显示时什么都不做（收起时不构建调试内容）。刷新前后保持面板的滚动位置。
// 调试里的按钮（导出样本）和每次渲染都走这里，不调用 renderPanel(true)。
function refreshDebug() {
  // debug-box 是设置页重画时才创建的节点，不在 sidepanel.html 里，所以不用 $() 按 id 取，用最近一次创建时记下的引用
  const box = debugBoxEl;
  if (!box || !box.isConnected || !state.ui.debugOpen || state.ui.tab !== 'settings') return;
  // 用户正在复制失败后出现的文本框里选字：重建会让文本框丢掉焦点和选区，这时先不刷新，等它失去焦点后的下一次渲染再刷
  if (traceAreaEl && traceAreaEl.isConnected && document.activeElement === traceAreaEl) return;
  const panel = $('panel');
  const scrollTop = panel.scrollTop;
  box.replaceChildren(...debugView(currentChapter()));
  panel.scrollTop = scrollTop;
}

let debugBoxEl = null; // 设置页里装调试内容的容器（id 为 debug-box），settingsView 每次重画时更新
let cacheEls = null; // 设置页里"缓存"一节的按钮和结果文字，settingsView 每次重画时更新
let judgeTextEl = null; // 顶部判断提示里的文字和"仍然分析"按钮（id 为 book-judge 的容器里），init 里建好，之后只改文字和显示
let judgeButtonEl = null;

// 设置页里"缓存"一节：按钮的文字和禁用状态、清除结果，随当前章和确认状态变。
// 按钮和结果文字是 settingsView 建好的固定节点，这里只改文字和显示，不重建：render 很频繁，
// 重建按钮会让正在点的一次点击落空（和顶部的判断提示一样）。
function fillCache(els) {
  const ch = currentChapter();
  els.btn.textContent = clearArmedHere() ? '再点一次确认清除' : '清除本章缓存';
  els.btn.disabled = !ch;
  const shown = Boolean(state.ui.clearMsg) && state.ui.clearMsgChapter === ch;
  els.msg.hidden = !shown;
  els.msg.textContent = shown ? state.ui.clearMsg : '';
}

// 设置页没有显示时什么都不做。和 refreshDebug 一样，不重画设置页，没保存的输入不会被冲掉。
function refreshCache() {
  const els = cacheEls;
  if (!els || !els.btn.isConnected || state.ui.tab !== 'settings') return;
  fillCache(els);
}

// 保存设置时哪些字段改了，给调试日志用，只写字段名。API key 只写"API key 有改动"，绝不写 key 的值；
// profiles 里存着每个服务商的 key，同样只比较、不记录内容。
function changedSettingsText(before, after) {
  const items = ['provider', 'baseUrl', 'model', 'temperature', 'maxBatchChars'].filter((k) => String(before[k]) !== String(after[k]));
  const keyOf = (settings, id) => (settings.profiles && settings.profiles[id] && settings.profiles[id].apiKey) || '';
  if (before.apiKey !== after.apiKey || PROVIDER_IDS.some((id) => keyOf(before, id) !== keyOf(after, id))) items.push('API key 有改动');
  return items.length > 0 ? `改动的字段：${items.join('、')}` : '没有改动';
}

function field(label, input, note) {
  return h('div', { class: 'field' }, h('label', { text: label }), input, note ? h('div', { class: 'note', text: note }) : null);
}

function settingsView() {
  const s = state.settings;
  // 表单当前选的服务商，和设置页里暂存的各服务商设置（切换服务商时把表单里的值记进来，不立即保存，点"保存"才写入）。
  // 表单里的 apiKey、baseUrl、模型始终是当前选的服务商的值。
  let formProvider = resolveProvider(s.provider);
  let draftProfiles = { ...s.profiles };
  const inputs = {
    provider: h(
      'select',
      { class: 'ratio-select' },
      PROVIDER_IDS.map((id) => h('option', { value: id, text: PROVIDERS[id].name })),
    ),
    apiKey: h('input', { type: 'password', value: s.apiKey, autocomplete: 'off' }),
    baseUrl: h('input', { type: 'text', value: s.baseUrl }),
    model: h('input', { type: 'text', value: s.model, list: 'model-options' }),
    temperature: h('input', { type: 'number', value: String(s.temperature), step: '0.1', min: '0' }),
    maxBatchChars: h('input', { type: 'number', value: String(s.maxBatchChars), step: '100', min: '200' }),
  };
  inputs.provider.value = formProvider;
  // 模型输入框的候选列表和说明、key 输入框的提示、temperature 的上限，都随服务商变化，切换时原地更新，不重画设置页
  const modelList = h('datalist', { id: 'model-options' });
  const modelNote = h('div', { class: 'note' });
  const applyProvider = () => {
    const p = PROVIDERS[formProvider];
    inputs.apiKey.placeholder = p.keyPlaceholder;
    modelList.replaceChildren(...p.models.map((m) => h('option', { value: m })));
    modelNote.textContent = p.modelNote;
    modelNote.hidden = !p.modelNote;
    const max = requestOptions(formProvider, inputs.model.value).maxTemperature;
    inputs.temperature.max = String(max);
    // 切到上限更低的服务商时，表单里超过上限的值一起截下来，免得显示的和保存的不一样
    if (Number(inputs.temperature.value) > max) inputs.temperature.value = String(max);
  };
  applyProvider();
  inputs.provider.addEventListener('change', (e) => {
    const next = resolveProvider(e.target.value);
    const r = switchProvider({
      profiles: draftProfiles,
      from: formProvider,
      to: next,
      form: { apiKey: inputs.apiKey.value, baseUrl: inputs.baseUrl.value, model: inputs.model.value },
    });
    draftProfiles = r.profiles;
    formProvider = next;
    inputs.apiKey.value = r.form.apiKey;
    inputs.baseUrl.value = r.form.baseUrl;
    inputs.model.value = r.form.model;
    applyProvider();
  });
  const msg = h('div', { class: 'msg' });
  const showMsg = (text, isErr) => {
    msg.className = 'msg' + (isErr ? ' err' : '');
    msg.textContent = text;
  };

  // 表单里的值换算成要保存的设置字段（含 provider 和 profiles）；"测试连接"也用它，所以测的是表单里选的服务商。
  const read = () =>
    settingsFromForm(
      {
        provider: formProvider,
        apiKey: inputs.apiKey.value,
        baseUrl: inputs.baseUrl.value,
        model: inputs.model.value,
        temperature: inputs.temperature.value,
        maxBatchChars: inputs.maxBatchChars.value,
      },
      draftProfiles,
      DEFAULT_SETTINGS,
    );

  // 划线配色：改动后立即保存，不走下面的"保存"按钮。正文划线和图例由内容脚本监听设置变化，立刻重画。
  // 设置里的值不在方案里（手动改过存储）时，currentScheme 会退回默认方案。
  const schemeSel = h(
    'select',
    { class: 'ratio-select' },
    LS.SCHEME_IDS.map((id) => h('option', { value: id, text: LS.SCHEMES[id].name })),
  );
  schemeSel.value = currentScheme();
  schemeSel.addEventListener('change', (e) => {
    saveSettings({ lineScheme: LS.resolveScheme(e.target.value) })
      .then(() => scheduleRender())
      .catch((err) => console.error('[dra] 保存设置出错', err));
  });

  // 划线比例：改动后立即保存，不走下面的"保存"按钮。正文划线由内容脚本监听设置变化，立刻重画，不需要重新分析。
  // 设置里的值不在选项里（手动改过存储）时，下拉框显示默认的 20%。
  const ratioSel = h(
    'select',
    { class: 'ratio-select' },
    MS.RATIO_OPTIONS.map((r) => h('option', { value: String(r), text: `${Math.round(r * 100)}%` })),
  );
  const shownRatio = currentRatio();
  ratioSel.value = String(MS.RATIO_OPTIONS.includes(shownRatio) ? shownRatio : MS.DEFAULT_RATIO);
  ratioSel.addEventListener('change', (e) => {
    saveSettings({ markRatio: Number(e.target.value) })
      .then(() => scheduleRender())
      .catch((err) => console.error('[dra] 保存设置出错', err));
  });

  const saveBtn = h('button', {
    type: 'button',
    text: '保存',
    onclick: async () => {
      const next = read();
      trace('action', { name: '保存设置', detail: changedSettingsText(state.settings, next) });
      await saveSettings(next);
      showMsg('已保存', false);
      scheduleRender();
      scheduleRefill({ force: true });
      scheduleJudge(); // 新书可能是因为没有 API key 才没判断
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

  // 缓存：清除当前这一章的分析缓存，点两次确认。按钮是固定节点，由 refreshCache 随渲染更新文字和禁用状态
  cacheEls = {
    btn: h('button', { type: 'button', onclick: () => onClear().catch((e) => console.error('[dra]', e)) }),
    msg: h('div', { class: 'msg', hidden: true }),
  };
  fillCache(cacheEls);

  // 调试信息：默认收起，展开状态记在 state.ui.debugOpen。内容放在 debug-box 里，由 refreshDebug 随渲染刷新；
  // 收起时清空，不构建调试内容。
  const debugBox = h('div', { id: 'debug-box' });
  debugBoxEl = debugBox;
  if (state.ui.debugOpen) debugBox.replaceChildren(...debugView(currentChapter()));
  const debugFold = h(
    'details',
    {
      class: 'fold',
      open: state.ui.debugOpen,
      ontoggle: (e) => {
        const fold = e.target;
        // 设置页已经被重画掉的旧节点，不再处理
        if (!fold.isConnected) return;
        // 重画设置页时按 debugOpen 设 open 属性也会触发一次 toggle，那时内容已经填好，不用再填
        if (fold.open === state.ui.debugOpen && debugBox.childElementCount > 0) return;
        state.ui.debugOpen = fold.open;
        if (fold.open) refreshDebug();
        else debugBox.replaceChildren();
      },
    },
    h('summary', { text: '调试信息' }),
    debugBox,
  );

  return [
    h('h3', { text: '显示' }),
    field('划线配色', schemeSel, '改动立即生效。'),
    field('划线比例', ratioSel, '正文划线字数大致不超过正文的这个比例，按批选出，重要度高的优先；改动立即生效，不需要重新分析。'),
    h('h3', { text: '接口' }),
    field('服务商', inputs.provider, '切换后下面的 API key、baseUrl、模型会换成该服务商各自保存的；点"保存"才生效。'),
    field('API key', inputs.apiKey, '只保存在本机 chrome.storage.local。'),
    field('baseUrl', inputs.baseUrl, '换成别的域名时，需要在 manifest.json 的 host_permissions 里加上对应的域名。'),
    h('div', { class: 'field' }, h('label', { text: '模型' }), inputs.model, modelNote),
    modelList,
    field('temperature', inputs.temperature),
    field('每批字数上限', inputs.maxBatchChars),
    h('div', { class: 'btn-row' }, saveBtn, testBtn),
    msg,
    h('h3', { text: '缓存' }),
    h('div', { class: 'btn-row' }, cacheEls.btn),
    h('div', { class: 'note', text: '清除当前这一章的分析结果和对话历史，之后会重新分析。' }),
    cacheEls.msg,
    debugFold,
  ];
}

// ---------- 按钮 ----------

// 导出样本在设置页的调试信息里，清除本章缓存在设置页的"缓存"一节。它们只刷新各自那一块（refreshDebug、refreshCache），
// 不调用 renderPanel(true)，否则会重画整个设置页，冲掉没保存的输入。
async function onExport() {
  state.ui.exportErr = false;
  state.ui.exportMsg = '导出中…';
  refreshDebug();
  try {
    const r = await chrome.tabs.sendMessage(state.tab.id, { type: MSG.EXPORT });
    if (!r || !r.ok) throw new Error((r && r.error) || '内容脚本没有返回结果');
    state.ui.exportMsg = `已导出 ${r.filename}（${r.pages} 页，${Math.round(r.bytes / 1024)} KB）。请把下载的文件放进 fixtures/。`;
  } catch (err) {
    state.ui.exportErr = true;
    state.ui.exportMsg = `导出失败：${err.message || err}`;
  }
  refreshDebug();
}

// 点第一次之后 5 秒自动取消确认的定时器。重新点第一次、确认清除时都先清掉旧的，
// 免得上一次留下的定时器提前取消这一次的确认。
let clearTimer = null;

// 点过第一次、而且点的就是现在这本书的这一章。翻到别的章或换了书之后不算，按钮恢复成"清除本章缓存"。
function clearArmedHere() {
  const armed = state.ui.clearArmed;
  const ch = currentChapter();
  return Boolean(armed && state.book && armed.bookKey === state.book.key && armed.chapterId === ch);
}

function disarmClear() {
  clearTimeout(clearTimer);
  clearTimer = null;
  state.ui.clearArmed = null;
}

async function onClear() {
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  if (!ch || !analyzer) return;
  // 侧边栏里不一定支持 confirm 弹窗，改成点两次确认：第一次只改按钮文字，5 秒内在同一章再点才清除。
  // 点第一次之后翻到了别的章，再点算重新点第一次，确认的是新的这一章。
  if (!clearArmedHere()) {
    disarmClear();
    state.ui.clearArmed = { bookKey: state.book.key, chapterId: ch };
    state.ui.clearMsg = '';
    refreshCache();
    clearTimer = setTimeout(() => {
      clearTimer = null;
      state.ui.clearArmed = null;
      refreshCache();
    }, 5000);
    return;
  }
  disarmClear();
  trace('action', { name: '清除本章缓存', detail: `章 ${ch}` });
  await analyzer.clearChapter(ch);
  state.errors.delete(ch);
  state.ui.checklistError = '';
  state.ui.clearMsg = '已清除本章缓存';
  state.ui.clearMsgChapter = ch;
  refreshCache();
  scheduleRender();
}

// "仍然分析"：判断为不适合的书，用户决定还是要自动分析。和勾上"自动分析"一样，只影响这一本书。
async function onForceAnalyze() {
  const book = state.book;
  if (!book) return;
  trace('action', { name: '仍然分析' });
  try {
    await saveBookRecord(book.key, { auto: true });
  } finally {
    scheduleRefill({ force: true });
    scheduleRender();
  }
}

// "自动分析"复选框：改的是当前这本书的记录，不再改全局设置。
async function onToggleAuto(checked) {
  const book = state.book;
  if (!book) return;
  trace('action', { name: checked ? '勾选自动分析' : '取消自动分析' });
  try {
    await saveBookRecord(book.key, { auto: checked });
  } finally {
    if (checked) scheduleRefill({ force: true });
    scheduleRender();
  }
}

// 设置页里的"重新判断"：清掉这本书的判断和手动设置，重新问一次模型（不走"以前分析过"的捷径）。
// 和调试信息里别的按钮一样，只刷新调试信息那一块（refreshDebug 随渲染刷新），不重画整个设置页。
async function onRejudge() {
  const book = state.book;
  if (!book) return;
  trace('action', { name: '重新判断' });
  state.judgeFailed.delete(book.key);
  state.rejudge.add(book.key);
  try {
    await saveBookRecord(book.key, { auto: null, judge: null });
  } finally {
    scheduleJudge();
    scheduleRender();
  }
}

async function onAnalyze() {
  const ch = currentChapter();
  if (!ch) return;
  trace('action', { name: '立即分析', detail: `章 ${ch}` });
  await runAnalyze(ch, true);
}

async function onChecklist() {
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  const seg = ch ? segmentOf(ch) : null;
  if (!ch || !analyzer || !seg) return;
  // 按钮的禁用状态要等下一次渲染才更新，这里同步挡住重复点击：同一时间只生成一份清单
  if (state.ui.checklistBusy) return;
  trace('action', { name: '生成本章清单', detail: `章 ${ch}` });
  state.ui.checklistBusy = true;
  state.ui.checklistError = '';
  scheduleRender();
  try {
    // 记下"覆盖了哪些要点"（生成时这一章看过的），清单之后新记下的要点以它为界，显示在"之后记下的"里
    const session = await analyzer.getSession(ch);
    const entry = await loadSeen(seenEntry(analyzer.bookKey, ch));
    const covered = seenPointsOf(session, seg, entry).map((k) => k.point);
    const r = await analyzer.generateChecklist(ch, seg.paragraphs, { covered });
    if (r.ok) {
      // 清单只在"本章"范围里显示，临时切过去，免得生成完却看不到；不改设置里记住的范围
      state.ui.tab = 'points';
      state.ui.scopeOverride = 'chapter';
    } else {
      state.ui.checklistError = r.error;
    }
  } catch (err) {
    state.ui.checklistError = String(err && err.message ? err.message : err);
  }
  if (state.ui.checklistError) trace('error', { chapterId: ch, text: `生成清单失败：${state.ui.checklistError}` });
  state.ui.checklistBusy = false;
  renderTabs();
  renderPanel(true);
  scheduleRender();
}

// ---------- 初始化 ----------

function init() {
  // 判断提示里的文字和按钮：建一次，之后只改文字和显示（见 renderBookJudge）
  judgeTextEl = h('span', { class: 'book-judge-text' });
  judgeButtonEl = h('button', {
    type: 'button',
    text: '仍然分析',
    onclick: () => onForceAnalyze().catch((e) => console.error('[dra]', e)),
  });
  $('book-judge').replaceChildren(judgeTextEl, judgeButtonEl);
  $('btn-analyze').addEventListener('click', () => onAnalyze().catch((e) => console.error('[dra]', e)));
  $('btn-checklist').addEventListener('click', () => onChecklist().catch((e) => console.error('[dra]', e)));
  $('chk-auto').addEventListener('change', (e) => onToggleAuto(e.target.checked).catch((err) => console.error('[dra]', err)));
  $('chk-highlight').addEventListener('change', async (e) => {
    trace('action', { name: '高亮', detail: e.target.checked ? '开' : '关' });
    await saveSettings({ highlight: e.target.checked });
    scheduleRender();
  });
  $('chk-legend').addEventListener('change', async (e) => {
    trace('action', { name: '图例', detail: e.target.checked ? '开' : '关' });
    await saveSettings({ legend: e.target.checked });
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

  // 侧边栏关闭前尽量把还没写回的看过的段落写掉（异步写入不保证能完成，丢了只是少记几个段落）
  window.addEventListener('pagehide', () => {
    flushSeen().catch(() => {});
  });

  // 一打开就取侧边栏所在的窗口：这一刻用户正在用的就是这个窗口
  loadOwnWindow();
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  // 切换标签页的事件对所有窗口都会触发，只理会侧边栏所在窗口里的（见 panel-tab.js 开头的说明）
  chrome.tabs.onActivated.addListener(({ windowId }) => {
    if (inPanelWindow(windowId, state.windowId)) refreshTab('activated');
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (shouldRefreshOnUpdate({ tabId, info, tab, boundTabId: state.tab.id, ownWindowId: state.windowId })) refreshTab('updated');
  });
  // 已绑定的标签页被 Chrome 换成了新的 id（比如页面被丢弃后重新载入）：按新的重新找
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    if (removedTabId === state.tab.id) refreshTab('replaced');
  });
  // 侧边栏从隐藏变回可见（比如窗口最小化后恢复）：重新找一次，顺便要一次最新的快照
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshTab('visible');
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    state.settings = normalizeSettings(changes[SETTINGS_KEY].newValue, DEFAULT_SETTINGS);
    rememberKeys();
    scheduleJudge();
    scheduleRender();
  });

  loadSettings()
    .then(() => refreshTab('init'))
    .then(() => {
      render();
      renderPanel(true);
    })
    .catch((e) => console.error('[dra] 初始化失败', e));
  render();
}

init();

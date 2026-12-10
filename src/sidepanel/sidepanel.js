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
} from '../lib/config.js';
import { segmentChapter, overlappedPages } from '../lib/segment.js';
import { sectionTopStatus } from '../lib/sections.js';
import { createAnalyzer, selectCandidates, emptySession, keySentences, summarizeResults } from '../lib/analyzer.js';
import { chapterComparator, orderLoadedPages, heldIds, pagesOf, refillDecision } from '../lib/refill.js';
import { chatJson, testConnection } from '../lib/deepseek.js';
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
  chapterEnded,
  lastPageOf,
  latestSummary,
  uncoveredPoints,
  nextConsolidation,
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
const RENDER_DEBOUNCE_MS = 60;
const SEEN_SAVE_DEBOUNCE_MS = 1000; // 看过的段落写回存储的去抖
const SEEN_MARK_DEBOUNCE_MS = 150; // 页数据到达后补记看过的段落的去抖（页数据是一页一条消息，不能每条都重新分段）
const CONSOLIDATE_DEBOUNCE_MS = 1000; // 自动整理的检查去抖

const state = {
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
  lastChapter: null, // 最近一次上报页所属的章节
  prevChapter: null, // 位置从这一章切到了别的章：上一次所在的章，章末判断要用
  prevChapterAtEnd: false, // 离开 prevChapter 时，可见页里有没有它已知的最后一页（从目录跳走时没有）
  pageSeq: new Map(), // 页 id -> 收到这一页的先后序号，章末判断要用
  pageSeqNext: 0,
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
  consolidateTimer: null,
  termsRequested: new Set(), // 已经请求过读取术语缓存的 bookKey
  // 自动整理的状态，键是 lockKey(bookKey, chapterId)：
  consolidating: new Set(), // 正在整理的章（中途整理、章末整理和手动生成清单共用，同一章同时只跑一个）
  mergeFailedAt: new Map(), // 中途整理失败时没覆盖的要点数，数量增加后才再试
  endFailed: new Set(), // 章末整理失败过，不自动重试，等用户手动点按钮
  ui: {
    uncoveredOpen: false, // "之后记下的"折叠块是否展开（render 会重建 DOM，展开状态要记在这里）
    allPointsOpen: false, // "阅读中记下的全部"折叠块是否展开
    debugOpen: false, // 设置页里"调试信息"折叠块是否展开（展开时才构建调试内容，并随渲染刷新）
    tab: 'paragraphs',
    onlyCurrent: false,
    scrollToVisible: false,
    checklistBusy: false,
    checklistError: '',
    scopeOverride: null, // 手动生成清单后临时切到"本章"，不改设置里记住的范围；点范围按钮时清掉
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
    });
    state.analyzers.set(book.key, a);
  }
  return a;
}

function currentAnalyzer() {
  return state.book ? analyzerFor(state.book) : null;
}

async function loadSettings() {
  state.settings = normalizeSettings(await storage.get(SETTINGS_KEY), DEFAULT_SETTINGS);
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
  state.staticPages = null;
  state.lastChapter = null;
  state.prevChapter = null;
  state.prevChapterAtEnd = false;
  state.pageSeq = new Map();
  state.errors = new Map();
  state.loadingSessions = new Set();
  clearTimeout(state.refillTimer);
  state.refillTimer = null;
  state.refillForce = false;
  state.refill = null;
}

// 内容脚本上报的 book 与当前不同（翻到别的书）时，丢弃旧书的页数据。
function applyBook(book) {
  if (!book || !book.key) return;
  if (!state.book || state.book.key !== book.key) resetBookData();
  state.book = book;
}

// 记下内容脚本转来的阅读器页码表。内容来自页面，先整理（丢掉不合法的项），整理后一项都不剩就当没有表。
function setStaticPages(raw) {
  const pages = normalizeStaticPages(raw);
  state.staticPages = pages.length ? { count: pages.length, byChapter: staticPagesByChapter(pages) } : null;
}

// 页 id 相同的页直接覆盖。重新分页（改窗口宽度、开关侧边栏、改字号）之后页 id 全变，
// 新到的页和旧版式里已有的页偏移范围重叠，要把旧页删掉，否则新旧两套页会在分段时交错拼在一起（判断见 segment.js 的 overlappedPages）。
// 段落 id 是章节加段落起始偏移，和分页无关，所以分析结果不受影响。
function mergePages(pages) {
  const touched = new Set();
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
    for (const id of overlappedPages(m, list)) {
      m.delete(id);
      state.pageSeq.delete(id);
    }
    for (const p of list) {
      if (!state.pageSeq.has(p.pageId)) state.pageSeq.set(p.pageId, ++state.pageSeqNext);
      m.set(p.pageId, p);
    }
    touched.add(ch);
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
// 要点页的"本章"范围和自动整理只看已经看过的段落里的要点，阅读器预加载、还没读到的不算。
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

// ---------- 自动整理 ----------
// 两种整理，都只在 canAuto() 为真时做，检查都放在 maybeConsolidate 里，由去抖的 scheduleConsolidate 调用：
//   中途整理：当前章里看过的、还没整理的要点攒够 ANALYZE.mergeThreshold 条，整理一次"到目前为止"
//   章末整理：读到章节结尾，且这一章看过的要点多于 ANALYZE.checklistMinPoints 条，整理全章一次（清单请求）
// 触发条件的判断在 points.js 的 nextConsolidation 里。

function lockKey(bookKey, chapterId) {
  return `${bookKey}\n${chapterId}`;
}

// 只在两处调用：位置更新之后（setPosition）和 runAnalyze 完成之后。
// 不要放进 render，也不要挂在 analyzer 的 onChange 上：每次 persist 和每次 inflight 变化都会触发 onChange。
function scheduleConsolidate() {
  if (!canAuto()) return;
  clearTimeout(state.consolidateTimer);
  state.consolidateTimer = setTimeout(() => {
    state.consolidateTimer = null;
    maybeConsolidate().catch((err) => console.error('[dra] 自动整理出错', err));
  }, CONSOLIDATE_DEBOUNCE_MS);
}

async function maybeConsolidate() {
  if (!canAuto()) return;
  const book = state.book;
  const current = currentChapter();
  // 可见页涉及的章，加上上一次所在的章（翻进下一章之后要给上一章做章末整理）
  const chapters = chaptersOfPages(state.position.visiblePageIds);
  if (state.prevChapter && !chapters.includes(state.prevChapter)) chapters.push(state.prevChapter);
  if (current && !chapters.includes(current)) chapters.push(current);
  for (const ch of chapters) {
    if (!state.book || state.book.key !== book.key) return; // 中途换书了
    await consolidateChapter(book, ch, ch === current);
  }
}

async function consolidateChapter(book, ch, isCurrent) {
  const analyzer = analyzerFor(book);
  const lock = lockKey(book.key, ch);
  if (state.consolidating.has(lock)) return;
  const session = await analyzer.getSession(ch);
  const entry = await loadSeen(seenEntry(book.key, ch));
  // 从这里到 consolidating.add 之间不能有 await：检查和占位要在同一个同步段里完成，同一章才不会同时跑两个整理
  if (state.consolidating.has(lock) || !canAuto() || !state.book || state.book.key !== book.key) return;
  const seg = segmentOf(ch);
  if (!seg) return;

  const seen = seenPointsOf(session, seg, entry);
  const summary = latestSummary(session);
  const uncovered = uncoveredPoints(seen, summary);
  const action = nextConsolidation({
    checklist: session.checklist,
    ended: chapterEnded({
      chapterId: ch,
      visiblePageIds: state.position.visiblePageIds,
      pagesByChapter: pagesByChapterMap(),
      prevChapterId: state.prevChapter,
      prevLeftAtEnd: state.prevChapterAtEnd,
      pageSeq: state.pageSeq,
    }),
    isCurrent,
    seenCount: seen.length,
    uncoveredCount: uncovered.length,
    endFailed: state.endFailed.has(lock),
    mergeFailedAt: state.mergeFailedAt.has(lock) ? state.mergeFailedAt.get(lock) : null,
    minPoints: ANALYZE.checklistMinPoints,
    mergeThreshold: ANALYZE.mergeThreshold,
  });
  if (!action) return;

  state.consolidating.add(lock);
  scheduleRender();
  try {
    if (action === 'end') {
      const r = await analyzer.generateChecklist(ch, seg.paragraphs, { chapterEnd: true, covered: seen.map((k) => k.point) });
      if (!r.ok) {
        state.endFailed.add(lock); // 失败后不自动重试，等用户手动点"生成本章清单"
        console.warn('[dra] 章末整理失败：', r.error);
      }
    } else {
      const r = await analyzer.mergePoints(ch, { previous: summary ? summary.points : [], added: uncovered });
      if (r.ok) {
        state.mergeFailedAt.delete(lock);
      } else {
        state.mergeFailedAt.set(lock, uncovered.length); // 没覆盖的要点增加之后才再试
        console.warn('[dra] 中途整理失败：', r.error);
      }
    }
  } finally {
    state.consolidating.delete(lock);
    scheduleRender();
  }
  // 这里不再调用 scheduleConsolidate：只在位置更新和 runAnalyze 完成之后检查。
  // 请求期间攒下的要点，由下一次翻页或下一次分析完成时的检查接上。
}

// ---------- 调度 ----------

function canAuto() {
  return Boolean(state.book && state.settings.autoAnalyze && hasKey());
}

// opts：补齐式分析传 { holdLastPage, visiblePageIds }，原样交给 analyzer.analyzePending。
async function runAnalyze(chapterId, includeTrailing, opts = {}) {
  const book = state.book;
  if (!book) return null;
  const seg = segmentOf(chapterId);
  if (!seg) return null;
  const analyzer = analyzerFor(book);
  const summary = await analyzer.analyzePending(chapterId, seg.paragraphs, { ...opts, includeTrailing });
  if (summary.error) state.errors.set(chapterId, summary.error);
  else state.errors.delete(chapterId);
  scheduleRender();
  scheduleConsolidate(); // 分析出了新要点，可能攒够了
  return summary;
}

// ---------- 补齐式分析 ----------
// 不再每来一批新页就分析一次：阅读器每翻一屏都会补几页，每批只有一屏左右，批与批的分界太多。
// 现在页数据、位置、设置变化时都只调用 scheduleRefill，由 evaluateRefill 判断要不要分析：
// 当前屏后面已分析的页数降到已加载页数的一半时，才把已加载、没分析的段落一次补齐。
// 判断规则在 refill.js，留后和后文参考的做法在 analyzer.js。

// force 为 true 时只要有待分析的页就分析，不看余量（保存设置、打开自动分析）。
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

async function evaluateRefill(force) {
  const book = state.book;
  if (!book || !canAuto()) return;
  const analyzer = analyzerFor(book);
  // 可见页只取一次，留后、判断、发给 analyzer 都用同一份。之后位置再变会有新的一次判断
  const visible = state.position.visiblePageIds;
  const compare = chapterComparator(state.staticPages ? state.staticPages.byChapter : null);
  const chapters = refillChapters(visible, compare);
  if (!chapters) return;
  const order = orderLoadedPages(new Map(chapters.map((ch) => [ch, [...state.pages.get(ch).keys()]])), compare);

  // 有待分析段落的页：候选段落去掉这一轮已经排上的（正在请求或还在排队）和留后的之后，它们所在的页。
  // 已经排上的段落按已覆盖算：不去掉的话，一轮进行中又会判定要分析，analyzer 把它记成 rerun，
  // 这一轮结束后马上再跑一轮只带新加载的几页，产生一个很小的批次。
  // 一轮结束后不自动重新判断（接口一直报错时会变成死循环），下一次翻页或页数据到来时自然会再判断。
  const pending = new Set();
  for (const ch of chapters) {
    const session = await analyzer.getSession(ch);
    const seg = segmentOf(ch);
    if (!seg) continue;
    const queued = analyzer.getQueued(ch);
    const candidates = selectCandidates(session, seg.paragraphs, { includeTrailing: false }).filter((p) => !queued.has(p.id));
    const held = holdFor(ch, compare) ? heldIds(seg.paragraphs, candidates, visible) : new Set();
    for (const id of pagesOf(candidates.filter((p) => !held.has(p.id)))) pending.add(id);
  }
  // 等待期间换了书（或者关掉了自动分析）就不用判断了。内容脚本每条消息里的 book 都是新对象，所以比较 key，不比较对象
  if (!canAuto() || state.book.key !== book.key) return;

  const d = refillDecision({ order, visiblePageIds: visible, pendingPageIds: pending, ratio: ANALYZE.refillRatio, force });
  state.refill = { ...d, at: Date.now() };
  scheduleRender(); // 调试信息里的"后文余量"要刷新
  if (!d.analyze) return;
  for (const ch of d.chapters) {
    runAnalyze(ch, false, { holdLastPage: holdFor(ch, compare), visiblePageIds: visible }).catch((err) =>
      console.error('[dra] 自动分析出错', err),
    );
  }
}

function setPosition(pos) {
  const prev = currentChapter();
  const prevPosChapter = state.position.chapterId; // 上一次位置所在的章，不受预加载的页影响
  const prevVisible = state.position.visiblePageIds;
  const prevKey = prevVisible.join('|');
  state.position = { chapterId: pos.chapterId || null, visiblePageIds: pos.visiblePageIds || [] };
  if (state.position.visiblePageIds.join('|') !== prevKey) state.ui.scrollToVisible = true;
  if (prevPosChapter && state.position.chapterId && prevPosChapter !== state.position.chapterId) {
    state.prevChapter = prevPosChapter;
    // 离开时看的是不是它已知的最后一页：从目录跳到后面的章节时不是，章末判断不能把它当成读完了
    const last = lastPageOf(pagesByChapterMap(), prevPosChapter);
    state.prevChapterAtEnd = Boolean(last && prevVisible.includes(last));
  }
  const now = currentChapter();
  // 切换到新章节时，把上一章最后一段也分析掉
  if (prev && now && prev !== now && canAuto()) {
    runAnalyze(prev, true).catch((err) => console.error('[dra] 章节切换时分析出错', err));
  }
  markSeen();
  scheduleConsolidate();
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
    // 快照里没有页码表时保留已有的：内容脚本收到表之后就会发消息过来，快照的回复可能比那条消息早，不能拿旧的覆盖新的
    if (snap.staticPages != null) setStaticPages(snap.staticPages);
    // 先设位置再合并页：setPosition 比较的是"上一次所在章节"，合并页会改写 lastChapter
    if (snap.position && snap.position.chapterId) setPosition(snap.position);
    mergePages(snap.pages);
    markSeenSoon(); // setPosition 时页数据还没合并进来，这里补记一次
    scheduleRefill();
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
    // 位置消息可能比页数据先到：新到的页属于可见页所在的章时，补记一次看过的段落
    if (chaptersOfPages(state.position.visiblePageIds).some((ch) => touched.has(ch))) markSeenSoon();
    scheduleRefill();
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
  // 这一章正在自动整理时，手动生成清单要等它结束，同一章同时只跑一个整理
  const consolidating = Boolean(state.book && ch && state.consolidating.has(lockKey(state.book.key, ch)));
  $('btn-analyze').disabled = !canRun;
  $('btn-checklist').disabled = !canRun || consolidating;
  $('btn-checklist').textContent = state.ui.checklistBusy ? '生成中…' : consolidating ? '整理中…' : '生成本章清单';
  $('chk-auto').checked = Boolean(state.settings.autoAnalyze);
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

function renderTabs() {
  for (const btn of $('tabs').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.tab === state.ui.tab);
  }
}

// force 为 false 时不重画设置页，免得用户正在输入的内容被冲掉；
// 但设置页里的调试信息展开着时，仍然只刷新它自己那一块（refreshDebug）。
function renderPanel(force) {
  const panel = $('panel');
  const tab = state.ui.tab;
  if (tab === 'settings' && !force) {
    refreshDebug();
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
function foldBlock(title, openKey, children) {
  return h(
    'details',
    {
      class: 'fold',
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

// 本章：最近一次整理，加上之后记下的要点，以及这一章看过的全部要点。
function chapterPointsNodes(ch) {
  if (!ch || !state.book) return [h('div', { class: 'empty', text: '还没有读到页面。' })];
  ensureSession(ch);
  const session = viewSession(ch);
  const seg = segmentOf(ch);
  const entry = seenEntry(state.book.key, ch);
  ensureSeen(entry);
  const seen = seenPointsOf(session, seg, entry);
  const summary = latestSummary(session);
  const uncovered = uncoveredPoints(seen, summary);
  const withRefs = refAdder(session, seg); // 这一章只建一次，下面几个列表共用

  const out = [];
  if (summary) {
    out.push(
      h('h3', { text: summary.kind === 'checklist' ? (summary.chapterEnd ? '本章整理' : '本章整理（手动生成）') : '到目前为止' }),
    );
    if (summary.overview) out.push(h('div', { text: summary.overview }));
    out.push(pointList(withRefs(summary.points)));
    // 之后记下的：有整理时默认折叠，条数写在标题里；没有整理时下面直接展开
    if (uncovered.length > 0) out.push(foldBlock(`之后记下的（${uncovered.length} 条）`, 'uncoveredOpen', pointList(withRefs(uncovered))));
  } else {
    out.push(h('h3', { text: '要点' }));
    out.push(uncovered.length ? pointList(withRefs(uncovered)) : h('div', { class: 'empty', text: '还没有要点' }));
  }
  if (seen.length > 0) out.push(foldBlock(`阅读中记下的全部（${seen.length} 条）`, 'allPointsOpen', pointList(withRefs(seen))));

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
  low: '余量不足，补齐',
  'next-screen': '下一屏有没分析的段落',
  force: '手动触发',
  wait: '余量够，等待',
  idle: '没有要分析的',
  'no-position': '还不知道阅读位置',
};

function refillText(r) {
  if (!r) return '还没有判断过补齐';
  return (
    `后文余量：当前屏后面已加载 ${r.ahead} 页，已分析 ${r.covered} 页，降到 ${r.threshold} 页时补齐（一屏 ${r.screen} 页）` +
    `。上次判断（${fmtTime(r.at)}）：${REFILL_REASONS[r.reason] || r.reason}`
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
  // 阅读器的全书页码表：N 应该和阅读器页脚的总页数一致
  out.push(
    h('div', {
      class: 'msg',
      text: state.staticPages ? `页码表：${state.staticPages.count} 页` : '没有读到阅读器的页码表，要点和段落不显示页码',
    }),
  );
  out.push(h('div', { class: 'msg', text: refillText(state.refill) }));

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
        ['时间', '类型', '耗时', '段', '字', '小节', '命中', '未命中', '输出', '结果'],
        [...session.batches].reverse().map((b) => ({
          bad: !b.ok,
          cells: [
            fmtTime(b.at),
            b.kind === 'checklist' ? '清单' : b.kind === 'merge' ? '整理' : b.kind === 'section' ? '小节重点' : '批次',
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
    ),
  );
  return out;
}

// 设置页里的调试信息：只刷新 debug-box 里的内容，不重画整个设置页，没保存的输入不会被冲掉。
// 调试信息收起、设置页没有显示时什么都不做（收起时不构建调试内容）。刷新前后保持面板的滚动位置。
// 调试里的按钮（导出样本、清除本章缓存）和每次渲染都走这里，不调用 renderPanel(true)。
function refreshDebug() {
  // debug-box 是设置页重画时才创建的节点，不在 sidepanel.html 里，所以不用 $() 按 id 取，用最近一次创建时记下的引用
  const box = debugBoxEl;
  if (!box || !box.isConnected || !state.ui.debugOpen || state.ui.tab !== 'settings') return;
  const panel = $('panel');
  const scrollTop = panel.scrollTop;
  box.replaceChildren(...debugView(currentChapter()));
  panel.scrollTop = scrollTop;
}

let debugBoxEl = null; // 设置页里装调试内容的容器（id 为 debug-box），settingsView 每次重画时更新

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
      await saveSettings(read());
      showMsg('已保存', false);
      scheduleRender();
      scheduleRefill({ force: true });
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
    debugFold,
  ];
}

// ---------- 按钮 ----------

// 导出样本和清除本章缓存两个按钮在设置页的调试信息里。它们只刷新调试信息那一块（refreshDebug），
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

async function onClear() {
  const ch = currentChapter();
  const analyzer = currentAnalyzer();
  if (!ch || !analyzer) return;
  // 侧边栏里不一定支持 confirm 弹窗，改成点两次确认：第一次只改按钮文字，5 秒内再点才清除。
  if (!state.ui.clearArmed) {
    state.ui.clearArmed = true;
    refreshDebug();
    setTimeout(() => {
      if (!state.ui.clearArmed) return;
      state.ui.clearArmed = false;
      refreshDebug();
    }, 5000);
    return;
  }
  state.ui.clearArmed = false;
  await analyzer.clearChapter(ch);
  state.errors.delete(ch);
  state.mergeFailedAt.delete(lockKey(analyzer.bookKey, ch));
  state.endFailed.delete(lockKey(analyzer.bookKey, ch));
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
  const lock = lockKey(analyzer.bookKey, ch);
  if (state.consolidating.has(lock)) return; // 这一章正在自动整理，按钮此时是禁用的
  state.consolidating.add(lock);
  state.ui.checklistBusy = true;
  state.ui.checklistError = '';
  scheduleRender();
  try {
    // 手动生成的清单也要记下"覆盖了哪些要点"（生成时这一章看过的），否则这些要点会被当成还没整理，
    // 马上又触发一次中途整理。chapterEnd 为 false：它不能挡住之后读到章末时的自动整理。
    const session = await analyzer.getSession(ch);
    const entry = await loadSeen(seenEntry(analyzer.bookKey, ch));
    const covered = seenPointsOf(session, seg, entry).map((k) => k.point);
    const r = await analyzer.generateChecklist(ch, seg.paragraphs, { chapterEnd: false, covered });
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
  state.consolidating.delete(lock);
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
    if (e.target.checked) scheduleRefill({ force: true });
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

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.tabs.onActivated.addListener(() => refreshTab().catch((e) => console.error('[dra]', e)));
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tabId !== state.tab.id) return;
    if (info.status === 'complete' || info.url) refreshTab().catch((e) => console.error('[dra]', e));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    state.settings = normalizeSettings(changes[SETTINGS_KEY].newValue, DEFAULT_SETTINGS);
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

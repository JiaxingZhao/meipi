// 分析器：每章一个会话，负责分批、排队、调用模型、写结果。
// 依赖全部注入（client、storage、now、getSettings），单测里可以全部 mock。
//
//   client({ messages, maxTokens }) -> Promise<{ content, finishReason, usage, ms }>
//     模型、地址、key、temperature 由 client 自己带上（侧边栏里包一层 chatJson）。
//   storage：{ get(key), set(key, value), remove(key) }，都返回 Promise。
//   getSettings()：每次分析开始时读取，所以设置改动立即生效。
//
// 对话历史（session.messages）只追加、不修改，assistant 一侧存 API 返回的原始字符串，
// 这样后一次请求的前缀与前一次逐字相同，才能命中 DeepSeek 的上下文缓存。
//
// session 里记着 promptVersion。读出来的 session 版本与当前 PROMPT_VERSION 不一致（包括没有这个字段的
// v0.1 旧数据）就整个丢弃、按空 session 处理：旧对话历史是旧格式，和新提示词混用会让模型照着旧格式输出 key。
// 存储里的旧数据在下次 persist 时被覆盖。

import { ANALYZE, DEFAULT_SETTINGS, LABEL_IDS, MARK_TYPE_IDS, resultKey, sessionKey } from './config.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, buildBatchMessage, buildChecklistMessage } from './prompt.js';
import { parseModelJson, validateBatch, validateChecklist } from './validate.js';

function zeroUsage() {
  return { requests: 0, promptHit: 0, promptMiss: 0, completion: 0 };
}

export function emptySession({ bookKey, chapterId, bookTitle }) {
  return {
    bookKey,
    chapterId,
    bookTitle,
    promptVersion: PROMPT_VERSION,
    messages: [],
    results: {},
    failures: {},
    keyPoints: [],
    terms: [],
    checklist: null,
    usage: zeroUsage(),
    batches: [],
  };
}

// 把存储里读出来的 session 补齐缺失字段，避免旧数据或残缺数据让后面的代码报错。
// promptVersion 要先在原始数据上检查：下面合并时空 session 自带当前版本号，
// 先合并再检查的话，没有这个字段的旧数据会继承当前版本而被放过。
function normalizeSession(stored, base) {
  const usable = stored && typeof stored === 'object' && stored.promptVersion === PROMPT_VERSION;
  const s = { ...emptySession(base), ...(usable ? stored : {}) };
  s.messages = Array.isArray(s.messages) ? s.messages : [];
  s.results = s.results && typeof s.results === 'object' ? s.results : {};
  s.failures = s.failures && typeof s.failures === 'object' ? s.failures : {};
  // 要点是 [{ point, ids }]，不符合这个格式的条目丢掉（同一个 promptVersion 里不应该出现，只是防御）
  s.keyPoints = Array.isArray(s.keyPoints)
    ? s.keyPoints
        .filter((k) => k && typeof k.point === 'string' && k.point)
        .map((k) => ({ point: k.point, ids: Array.isArray(k.ids) ? k.ids.filter((id) => typeof id === 'string') : [] }))
    : [];
  s.terms = Array.isArray(s.terms) ? s.terms : [];
  s.usage = { ...zeroUsage(), ...(s.usage || {}) };
  s.batches = Array.isArray(s.batches) ? s.batches : [];
  return s;
}

// 把 API 返回的 usage 换算成 { promptHit, promptMiss, completion }。
function usageOf(raw) {
  const u = raw || {};
  const hit = u.prompt_cache_hit_tokens || 0;
  const miss = u.prompt_cache_miss_tokens ?? Math.max(0, (u.prompt_tokens || 0) - hit);
  return { promptHit: hit, promptMiss: miss, completion: u.completion_tokens || 0 };
}

function addUsage(total, u, requests) {
  total.requests += requests;
  total.promptHit += u.promptHit;
  total.promptMiss += u.promptMiss;
  total.completion += u.completion;
}

function sumUsage(a, b) {
  return {
    promptHit: a.promptHit + b.promptHit,
    promptMiss: a.promptMiss + b.promptMiss,
    completion: a.completion + b.completion,
  };
}

// 把要点 [{ point, ids }] 合并进 list：文字相同的是同一条，ids 取并集，不同的追加在后面。直接修改 list。
export function mergeKeyPoints(list, incoming) {
  for (const kp of incoming || []) {
    const ids = Array.isArray(kp.ids) ? kp.ids : [];
    const same = list.find((x) => x.point === kp.point);
    if (same) {
      for (const id of ids) if (!same.ids.includes(id)) same.ids.push(id);
    } else {
      list.push({ point: kp.point, ids: [...new Set(ids)] });
    }
  }
  return list;
}

function unitsOf(p) {
  return Array.isArray(p.units) ? p.units : [];
}

// 划线句的类型：span 的第三项。缺失或不是已知类型时按 claim 处理（和内容脚本画线的规则一致）。
function markTypeOf(span) {
  return MARK_TYPE_IDS.includes(span[2]) ? span[2] : 'claim';
}

// 一个段落里被划线的句子，给侧边栏卡片显示用，返回 [{ type, text }]。marks 为空时返回空数组。
// 按 spans（字节 offset）找单元，而不是按 marks 的编号取 units[n-1]：结果是按分析当时的切句存的，
// 后来加载了更多页，段落末尾的单元可能变长、编号可能对不上，用 offset 才能始终对应正文上划线的位置。
// 与 span 有重叠的单元都算，所以单元变长时显示的是变长后的整句。
export function keySentences(p, result) {
  if (!result || !Array.isArray(result.marks) || result.marks.length === 0 || !Array.isArray(result.spans)) return [];
  const units = unitsOf(p);
  const out = [];
  for (const span of result.spans) {
    if (!Array.isArray(span) || !Number.isFinite(span[0]) || !Number.isFinite(span[1])) continue;
    const text = units
      .filter((u) => u.start < span[1] && u.end > span[0])
      .map((u) => u.text)
      .join('');
    if (text) out.push({ type: markTypeOf(span), text });
  }
  return out;
}

// 汇总一章的分析结果，给调试 tab 用。
// 返回 { analyzed, byLabel, byMark, skippable, keyChars, chars, ratio }：
//   analyzed：有结果的段落数；byLabel：各类段落数；skippable：可跳过的段落数
//   byMark：{ claim, method, fact }，各类划线句的数量，按 spans 计，缺 type 或 type 未知的算 claim
//   keyChars、chars：划线字数合计、正文字数合计，只统计带 chars 字段的结果（旧结果没有）
//   ratio：划线占比 keyChars / chars，chars 合计为 0 时是 null
export function summarizeResults(results) {
  const out = { analyzed: 0, byLabel: {}, byMark: {}, skippable: 0, keyChars: 0, chars: 0, ratio: null };
  for (const id of LABEL_IDS) out.byLabel[id] = 0;
  for (const id of MARK_TYPE_IDS) out.byMark[id] = 0;
  for (const r of Object.values(results || {})) {
    if (!r || typeof r !== 'object') continue;
    out.analyzed += 1;
    if (Object.hasOwn(out.byLabel, r.label)) out.byLabel[r.label] += 1;
    if (r.skippable === true) out.skippable += 1;
    if (Array.isArray(r.spans)) {
      for (const span of r.spans) if (Array.isArray(span)) out.byMark[markTypeOf(span)] += 1;
    }
    if (Number.isFinite(r.chars)) {
      out.chars += r.chars;
      out.keyChars += Number.isFinite(r.keyChars) ? r.keyChars : 0;
    }
  }
  if (out.chars > 0) out.ratio = out.keyChars / out.chars;
  return out;
}

// 选出这一轮要分析的段落：
// 正文段落、还没有结果、失败次数不到上限、不是半截开头；
// includeTrailing 为 false 时，再排除半截结尾（最后一段可能还没加载完）。
export function selectCandidates(session, paragraphs, { includeTrailing = false, maxFailures = ANALYZE.maxFailures } = {}) {
  return (paragraphs || []).filter(
    (p) =>
      p.kind === 'text' &&
      !Object.hasOwn(session.results, p.id) &&
      (session.failures[p.id] || 0) < maxFailures &&
      !p.partialStart &&
      (includeTrailing || !p.partialEnd),
  );
}

// 分批。paragraphs 是章节全部段落（含标题），candidateIds 是要分析的段落 id。
// 每批的正文字数不超过 maxChars、段数不超过 maxParagraphs（标题不计），
// 单段超过上限时自己成一批。标题放进它后面第一个入选段落所在的批次，作为上下文。
export function planBatches(paragraphs, candidateIds, { maxChars, maxParagraphs = ANALYZE.maxBatchParagraphs }) {
  const batches = [];
  let cur = null;
  let curChars = 0;
  let curTexts = 0;
  let headings = [];
  for (const p of paragraphs) {
    if (p.kind === 'heading') {
      headings.push(p);
      continue;
    }
    if (!candidateIds.has(p.id)) {
      headings = []; // 标题后面紧跟的段落不在这一组里，标题作废
      continue;
    }
    const len = p.text.length;
    if (cur && (curTexts >= maxParagraphs || curChars + len > maxChars)) {
      batches.push(cur);
      cur = null;
    }
    if (!cur) {
      cur = [];
      curChars = 0;
      curTexts = 0;
    }
    cur.push(...headings, p);
    headings = [];
    curChars += len;
    curTexts += 1;
  }
  if (cur) batches.push(cur);
  return batches;
}

// 把一批拆成两半，每个标题跟着它后面的第一个正文段落走。只剩一个正文段落时返回 null。
export function splitBatch(items) {
  const textIdx = [];
  items.forEach((p, i) => {
    if (p.kind !== 'heading') textIdx.push(i);
  });
  if (textIdx.length < 2) return null;
  let cut = textIdx[Math.ceil(textIdx.length / 2)];
  while (cut > 0 && items[cut - 1].kind === 'heading') cut -= 1;
  return [items.slice(0, cut), items.slice(cut)];
}

export function createAnalyzer({
  bookKey,
  bookTitle,
  client,
  storage,
  now = () => Date.now(),
  getSettings = () => DEFAULT_SETTINGS,
  onChange = () => {},
}) {
  const sessions = new Map(); // chapterId -> session（内存缓存，与存储保持一致）
  const flows = new Map(); // chapterId -> { promise, rerun, inflight }

  function getFlow(chapterId) {
    let flow = flows.get(chapterId);
    if (!flow) {
      flow = { promise: null, rerun: null, inflight: new Set() };
      flows.set(chapterId, flow);
    }
    return flow;
  }

  async function loadSession(chapterId) {
    const cached = sessions.get(chapterId);
    if (cached) return cached;
    const stored = await storage.get(sessionKey(bookKey, chapterId));
    const again = sessions.get(chapterId); // 等待期间可能已被别处加载
    if (again) return again;
    const session = normalizeSession(stored, { bookKey, chapterId, bookTitle });
    sessions.set(chapterId, session);
    // 存储里有旧版本的会话：连同它的高亮结果一起删掉。否则页面上还按旧结果画遮罩，
    // 侧边栏却显示未分析，两边对不上；没填 key 或关了自动分析时这种状态会一直持续。
    if (stored && typeof stored === 'object' && session.promptVersion !== stored.promptVersion) {
      await storage.remove(sessionKey(bookKey, chapterId));
      await storage.remove(resultKey(bookKey, chapterId));
      onChange(chapterId);
    }
    return session;
  }

  // 已被 clearChapter 清掉的会话不再写回存储。
  function isStale(session) {
    return sessions.get(session.chapterId) !== session;
  }

  // 高亮只需要 start、end、label、skippable、spans（[start, end, type] 三元组的数组）。
  function compactResults(session) {
    const out = {};
    for (const [id, r] of Object.entries(session.results)) {
      out[id] = {
        start: r.start,
        end: r.end,
        label: r.label,
        skippable: r.skippable,
        spans: Array.isArray(r.spans) ? r.spans : [],
      };
    }
    return out;
  }

  async function persist(session) {
    if (isStale(session)) return;
    await storage.set(sessionKey(bookKey, session.chapterId), session);
    await storage.set(resultKey(bookKey, session.chapterId), compactResults(session));
    onChange(session.chapterId);
  }

  function pushLog(session, entry) {
    session.batches.push({ at: now(), ...entry });
    if (session.batches.length > ANALYZE.maxBatchLogs) {
      session.batches.splice(0, session.batches.length - ANALYZE.maxBatchLogs);
    }
  }

  function markFailed(session, ids) {
    for (const id of ids) session.failures[id] = (session.failures[id] || 0) + 1;
  }

  // 发一次请求。content 为空（包括全是空格）时，用同样的 messages 重试，最多 emptyRetries 次。
  // client 抛出的异常（网络、401、超时等）直接向上抛。
  async function callModel(messages) {
    let ms = 0;
    let requests = 0;
    let usage = { promptHit: 0, promptMiss: 0, completion: 0 };
    let resp;
    let parsed;
    for (let i = 0; i <= ANALYZE.emptyRetries; i++) {
      resp = await client({ messages, maxTokens: ANALYZE.maxTokens });
      requests += 1;
      ms += resp.ms || 0;
      usage = sumUsage(usage, usageOf(resp.usage));
      parsed = parseModelJson(resp.content);
      const retryable = resp.finishReason !== 'length' && !parsed.ok && parsed.error === 'empty';
      if (!retryable) break;
    }
    return { resp, parsed, ms, usage, requests };
  }

  // 请求的用量要计入总数：重试和失败的请求同样花了钱。
  function countUsage(session, call) {
    addUsage(session.usage, call.usage, call.requests);
  }

  async function processBatch(session, flow, items, isSupplement) {
    if (isStale(session)) return;
    const texts = items.filter((p) => p.kind !== 'heading');
    const ids = texts.map((p) => p.id);
    const chars = texts.reduce((sum, p) => sum + p.text.length, 0);
    // 每段的单元数，用来限定模型返回的 key 里的编号。没有 units 的段落按 0 个单元处理。
    const unitCounts = Object.fromEntries(texts.map((p) => [p.id, unitsOf(p).length]));
    const userContent = buildBatchMessage({
      bookTitle: session.bookTitle,
      chapterId: session.chapterId,
      paragraphs: items,
      isFirstTurn: session.messages.length === 0,
      isSupplement,
    });
    const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...session.messages, { role: 'user', content: userContent }];

    flow.inflight = new Set(ids);
    onChange(session.chapterId);

    let call;
    try {
      call = await callModel(messages);
    } catch (err) {
      // 接口或网络错误：不算这些段落的失败，否则 key 填错时每个段落会白白用掉两次机会。
      pushLog(session, { ms: 0, paragraphs: ids.length, chars, usage: usageOf(null), ok: false, error: errorText(err) });
      await persist(session);
      throw err;
    }
    if (isStale(session)) return;

    const { resp, parsed } = call;
    countUsage(session, call);
    const logBase = { ms: call.ms, paragraphs: ids.length, chars, usage: call.usage };

    if (resp.finishReason === 'length') {
      const halves = splitBatch(items);
      if (!halves) {
        markFailed(session, ids);
        pushLog(session, { ...logBase, ok: false, error: '输出被截断（finish_reason=length），只剩一段，记为失败' });
        await persist(session);
        return;
      }
      pushLog(session, { ...logBase, ok: false, error: '输出被截断（finish_reason=length），已拆成两半重试' });
      await persist(session);
      for (const half of halves) await processBatch(session, flow, half, isSupplement);
      return;
    }

    if (!parsed.ok) {
      markFailed(session, ids);
      const error = parsed.error === 'empty' ? '返回内容为空' : '返回内容不是合法的 json';
      pushLog(session, { ...logBase, ok: false, error });
      await persist(session);
      return;
    }

    // 模型常会让要点引用前面批次的段落，这些 id 也算有效（此时本批的结果还没写进 session.results）
    const v = validateBatch(parsed.value, ids, unitCounts, Object.keys(session.results));
    const okIds = Object.keys(v.results);
    if (okIds.length === 0) {
      markFailed(session, ids);
      pushLog(session, { ...logBase, ok: false, error: '返回里没有任何有效的段落结果' });
      await persist(session);
      return;
    }

    // 至少有一个有效结果：这一轮计入对话历史。assistant 存原始字符串，不要 parse 后再序列化。
    session.messages.push({ role: 'user', content: userContent }, { role: 'assistant', content: resp.content });
    const byId = new Map(texts.map((p) => [p.id, p]));
    for (const id of okIds) {
      const p = byId.get(id);
      const r = v.results[id];
      // marks 是 [{ n, type }]，按 n 升序。spans：每个 mark 对应单元的 [start, end, type]（start、end 是字节 offset）。
      // chars 和 keyChars 按同一种方式计字（码点数），后者是划线单元的字数合计，前者是整段正文的字数。
      const units = unitsOf(p);
      const spans = r.marks.map(({ n, type }) => [units[n - 1].start, units[n - 1].end, type]);
      const keyChars = r.marks.reduce((sum, { n }) => sum + Array.from(units[n - 1].text).length, 0);
      session.results[id] = {
        start: p.start,
        end: p.end,
        label: r.label,
        skippable: r.skippable,
        summary: r.summary,
        reason: r.reason,
        marks: r.marks,
        spans,
        chars: Array.from(p.text).length,
        keyChars,
      };
    }
    markFailed(session, v.missing);
    mergeKeyPoints(session.keyPoints, v.keyPoints);
    for (const t of v.terms) if (!session.terms.some((x) => x.term === t.term)) session.terms.push(t);
    pushLog(session, { ...logBase, ok: true, error: v.missing.length ? `有 ${v.missing.length} 段缺失，下次重试` : null });
    await persist(session);
  }

  function errorText(err) {
    const msg = err && err.message ? err.message : String(err);
    return err && err.status ? `${err.status} ${msg}` : msg;
  }

  // 已分析的段落，如果后来加载了更多页导致 end 变长，同步 end，让高亮覆盖完整的段落。
  async function syncRanges(session, paragraphs) {
    let changed = false;
    for (const p of paragraphs) {
      const r = Object.hasOwn(session.results, p.id) ? session.results[p.id] : null;
      if (r && p.kind === 'text' && r.end !== p.end) {
        r.end = p.end;
        changed = true;
      }
    }
    if (changed) await persist(session);
  }

  // 跑一轮：选段落、分批、依次请求。返回 { error }，error 不为空表示因为接口错误中止。
  async function runOnce(chapterId, paragraphs, includeTrailing, flow) {
    const session = await loadSession(chapterId);
    const settings = getSettings() || {};
    const maxChars = Number(settings.maxBatchChars) > 0 ? Number(settings.maxBatchChars) : DEFAULT_SETTINGS.maxBatchChars;

    await syncRanges(session, paragraphs);
    const candidates = selectCandidates(session, paragraphs, { includeTrailing });
    if (candidates.length === 0) return { error: null };

    // 比已有结果里最小的 start 还靠前的段落是补充轮（用户往回翻页时出现），单独成批，不与正常段落混批。
    // 还没有任何结果时没有"前面已发送的内容"，全部按正常段落处理。
    const starts = Object.values(session.results).map((r) => r.start);
    const minStart = starts.length ? Math.min(...starts) : -Infinity;
    const groups = [
      { isSupplement: true, ids: new Set(candidates.filter((p) => p.start < minStart).map((p) => p.id)) },
      { isSupplement: false, ids: new Set(candidates.filter((p) => p.start >= minStart).map((p) => p.id)) },
    ];

    try {
      for (const group of groups) {
        if (group.ids.size === 0) continue;
        const batches = planBatches(paragraphs, group.ids, { maxChars, maxParagraphs: ANALYZE.maxBatchParagraphs });
        for (const batch of batches) {
          if (isStale(session)) return { error: null };
          await processBatch(session, flow, batch, group.isSupplement);
        }
      }
    } catch (err) {
      return { error: errorText(err) };
    } finally {
      flow.inflight = new Set();
    }
    return { error: null };
  }

  // 分析这一章还没分析的段落。返回的 Promise 在整个流程（包括排队的 rerun）结束后才完成，
  // 完成值是 { runs, error }。同一章同一时间只跑一个流程，运行中再次调用只设一个 rerun 标记，
  // 用最新传入的段落在当前流程结束后再跑一次；中途有接口错误则不再 rerun。
  function analyzePending(chapterId, paragraphs, { includeTrailing = false } = {}) {
    const flow = getFlow(chapterId);
    if (flow.promise) {
      flow.rerun = {
        paragraphs,
        includeTrailing: includeTrailing || Boolean(flow.rerun && flow.rerun.includeTrailing),
      };
      return flow.promise;
    }
    flow.promise = (async () => {
      const summary = { runs: 0, error: null };
      let job = { paragraphs, includeTrailing };
      try {
        while (job) {
          flow.rerun = null;
          summary.runs += 1;
          const r = await runOnce(chapterId, job.paragraphs, job.includeTrailing, flow);
          if (r.error) {
            summary.error = r.error;
            break;
          }
          job = flow.rerun;
        }
      } catch (err) {
        console.error('[dra] 分析流程异常', err);
        summary.error = `内部错误：${errorText(err)}`;
      } finally {
        flow.promise = null;
        flow.rerun = null;
        flow.inflight = new Set();
        onChange(chapterId);
      }
      return summary;
    })();
    return flow.promise;
  }

  // 生成本章要点清单。先把还没分析的段落（含最后一段）分析完，再发清单请求。
  // 清单这一轮不追加进 session.messages。返回 { ok, error }。
  async function generateChecklist(chapterId, paragraphs) {
    const summary = await analyzePending(chapterId, paragraphs, { includeTrailing: true });
    if (summary.error) return { ok: false, error: summary.error };
    const session = await loadSession(chapterId);
    const knownIds = Object.keys(session.results);
    if (knownIds.length === 0) return { ok: false, error: '本章还没有分析结果' };

    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...session.messages,
      { role: 'user', content: buildChecklistMessage() },
    ];
    let call;
    try {
      call = await callModel(messages);
    } catch (err) {
      pushLog(session, { kind: 'checklist', ms: 0, paragraphs: 0, chars: 0, usage: usageOf(null), ok: false, error: errorText(err) });
      await persist(session);
      onChange(chapterId);
      return { ok: false, error: errorText(err) };
    }
    if (isStale(session)) return { ok: false, error: '本章缓存已被清除' };
    countUsage(session, call);

    const logBase = { kind: 'checklist', ms: call.ms, paragraphs: 0, chars: 0, usage: call.usage };
    let error = null;
    if (call.resp.finishReason === 'length') error = '输出被截断（finish_reason=length）';
    else if (!call.parsed.ok) error = call.parsed.error === 'empty' ? '返回内容为空' : '返回内容不是合法的 json';
    let checked = null;
    if (!error) {
      checked = validateChecklist(call.parsed.value, knownIds);
      if (!checked.overview && checked.checklist.length === 0) error = '返回里没有有效的要点清单';
    }
    if (error) {
      pushLog(session, { ...logBase, ok: false, error });
      await persist(session);
      onChange(chapterId);
      return { ok: false, error };
    }
    session.checklist = { overview: checked.overview, checklist: checked.checklist, at: now() };
    pushLog(session, { ...logBase, ok: true, error: null });
    await persist(session);
    onChange(chapterId);
    return { ok: true, error: null };
  }

  // 删除这一章的 session 和 result。正在跑的流程发现会话已被清掉后会自己停下，不再写回。
  async function clearChapter(chapterId) {
    sessions.delete(chapterId);
    await storage.remove(sessionKey(bookKey, chapterId));
    await storage.remove(resultKey(bookKey, chapterId));
    onChange(chapterId);
  }

  return {
    bookKey,
    bookTitle,
    analyzePending,
    generateChecklist,
    clearChapter,
    getSession: loadSession, // 异步，会从存储加载
    peek: (chapterId) => sessions.get(chapterId) || null, // 同步，只看内存缓存
    isRunning: (chapterId) => Boolean(flows.get(chapterId) && flows.get(chapterId).promise),
    getInflight: (chapterId) => (flows.get(chapterId) ? flows.get(chapterId).inflight : new Set()),
  };
}

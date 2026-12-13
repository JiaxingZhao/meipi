// 分析器：每章一个会话，负责分批、排队、调用模型、写结果。
// 依赖全部注入（client、storage、now、getSettings），单测里可以全部 mock。
//
//   client({ messages, maxTokens }) -> Promise<{ content, finishReason, usage, ms }>
//     模型、地址、key、temperature 由 client 自己带上（侧边栏里包一层 chatJson）。
//   storage：{ get(key), set(key, value), remove(key) }，都返回 Promise。
//   getSettings()：每次分析开始时读取，所以设置改动立即生效。
//
// 对话历史（session.messages）只追加、不修改，assistant 一侧存 API 返回的原始字符串，
// 这样后一次请求的前缀与前一次逐字相同，才能命中 DeepSeek、智谱 GLM、通义千问的上下文缓存。
// 思考模型的思考内容（reasoning_content）不进对话历史，历史里只存 message.content。
//
// 术语整本书共用一份缓存（termsKey），一个术语整本书只解释一次：每批发送前，把缓存里出现在本批正文里的术语名
// 列在这一批的 user 消息里，让模型不再重复解释；模型新给出的术语追加进缓存。session.terms 不再写入。
// 同一个术语在书里有几种写法时（比如多一个"的"），只存一条，其他写法记成它的别名（见 addTerms）。
//
// 补齐式分析：什么时候调用 analyzePending 由侧边栏决定（判断规则见 refill.js），这里只管调用时怎么分析：
//   holdLastPage 为 true 时，本章已加载的最后一页上、又不在可见页（visiblePageIds）上的候选段落这一次先不分析，
//   留给下一次（留后）。读者马上要看的可见页不会被留下。includeTrailing 为 true（章节切换、生成清单）时不留后。
//   后文参考：每一批的 user 消息后面附上紧接着的一段原文（最多 ANALYZE.contextChars 字，没有段落 id，只供参考，
//   不输出结果），让模型判断这一批最后几段时能看到后文。留后的段落正好成为这一批的后文。补充轮不带后文。
//   对话历史本来就是整章累积的，前文不用改。
//
// 重点句（3 级）按小节选，不由每段的 key 给出：小节结束、而且小节里的段落都有着落之后（见 sections.js 的 readySections），
// 在批次的 user 消息里列出这些小节，模型在 sectionTop 里给出 [{ id, n }]；这一轮没有批次可以捎带时（比如章节切换时
// 最后一节才结束），单独发一次请求。sectionTop 写完批次结果之后应用：把对应句子的重要度改成 3，找不到时插入一句。
// 小节记进 session.sectionTops 就算处理过，之后不再列出，即使模型对它什么也没给。
// 这会改动前面批次已经写好的 spans，所以那一批的选句（mark-select.js 按批分组）可能因此变化。这是已知的取舍：
// 预加载通常领先于阅读位置，被改动的多半是读者还没读到的页。
//
// onTrace(event)：可选的跟踪回调，侧边栏用它记按时间排的调试日志。事件是普通对象，字段只有 id、数量、字数、耗时、错误文字，
// 不含正文、提示词和模型输出。回调抛错只在控制台警告，不影响分析。事件有五种：
//   round-start  一轮开始（选好段落、算完留后之后）：chapterId、candidates、held、includeTrailing、holdLastPage、supplement、batches
//   round-end    一轮结束（正常、出错、会话被清除时提前返回都有）：chapterId、error
//   request-start  每次请求发出之前：kind（batch、section、checklist）、chapterId、paragraphIds、pageIds、chars、contextChars、supplement、sections
//   request-end    每次写批次日志时：kind、chapterId、ms、paragraphs、chars、contextChars、usage、ok、error、sections、tops、results
//   action       清掉碎片结果时（见 coveredResults）：name 为"清掉碎片结果"，detail 是章节 id 和删掉的段落 id；
//                读入术语缓存时合并了重复的术语（见 normalizeTerms）：name 为"合并重复术语"，detail 只有条数，不含术语名
//   内容为空时 callModel 里的重试算同一次请求，不单独通知；输出被截断拆成两半时，每一半各发一次请求。
//
// session 里记着 promptVersion。读出来的 session 版本与当前 PROMPT_VERSION 不一致（包括没有这个字段的
// v0.1 旧数据）就整个丢弃、按空 session 处理：旧对话历史是旧格式，和新提示词混用会让模型照着旧格式输出 key。
// 存储里的旧数据在下次 persist 时被覆盖。

import { ANALYZE, DEFAULT_SETTINGS, LABEL_IDS, MARK_TYPE_IDS, resultKey, sessionKey, termsKey } from './config.js';
import { termKey, termLooseKey, termNamesInText } from './points.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, buildBatchMessage, buildChecklistMessage, buildSectionTopMessage } from './prompt.js';
import { heldIds } from './refill.js';
import { coveredByResult, readySections } from './sections.js';
import { parseModelJson, validateBatch, validateChecklist, validateSectionTop } from './validate.js';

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
    keyPoints: [], // [{ point, ids }]，ids 是要点出自的段落 id
    terms: [], // 已弃用：术语改存整本书的缓存，这个字段只为兼容旧数据保留
    checklist: null, // 手动生成的本章清单 { overview, checklist, covered, at }
    batchSeq: 0, // 已成功写入结果的批次数，每次成功的请求加一，结果里的 batch 取自它
    sectionTops: {}, // { 小节id: { picks: [[段落id, 句子编号]], at } }，有记录的小节就是处理过了；picks 是真正标成 3 级的句子
    sectionTopFailures: {}, // { 小节id: 单独的小节重点请求失败的次数 }，达到上限后按"没有重点"记进 sectionTops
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
  // batchSeq 不能小于已有结果里最大的 batch，否则新批次会和旧批次重号，选句时被当成同一批
  let maxBatch = 0;
  for (const r of Object.values(s.results)) {
    if (r && Number.isInteger(r.batch) && r.batch > maxBatch) maxBatch = r.batch;
  }
  s.batchSeq = Number.isInteger(s.batchSeq) && s.batchSeq >= maxBatch ? s.batchSeq : maxBatch;
  s.sectionTops = cleanSectionTops(s.sectionTops);
  s.sectionTopFailures = cleanCounts(s.sectionTopFailures);
  s.usage = { ...zeroUsage(), ...(s.usage || {}) };
  s.batches = Array.isArray(s.batches) ? s.batches : [];
  return s;
}

// 存储里的 sectionTops：只留 picks 是数组的记录，picks 里只留 [段落id, 句子编号]。
function cleanSectionTops(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, rec] of Object.entries(value)) {
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.picks)) continue;
    const picks = rec.picks.filter((x) => Array.isArray(x) && typeof x[0] === 'string' && Number.isInteger(x[1])).map((x) => [x[0], x[1]]);
    out[id] = { picks, at: Number.isFinite(rec.at) ? rec.at : 0 };
  }
  return out;
}

// { id: 次数 }：只留值是非负整数的项。
function cleanCounts(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, n] of Object.entries(value)) if (Number.isInteger(n) && n >= 0) out[id] = n;
  return out;
}

// 把 API 返回的 usage 换算成 { promptHit, promptMiss, completion }；思考用掉的 token 大于 0 时再多一个 reasoning
// （已经包含在 completion 里，只是单列出来给批次日志显示）。
// client（chatJson）已经把智谱的字段统一成 DeepSeek 的了，这里再兼容一次，防止 mock 或旧数据直接给原始字段。
function usageOf(raw) {
  const u = raw || {};
  const hit = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
  const miss = u.prompt_cache_miss_tokens ?? Math.max(0, (u.prompt_tokens || 0) - hit);
  const out = { promptHit: hit, promptMiss: miss, completion: u.completion_tokens || 0 };
  const reasoning = u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0;
  if (Number.isFinite(reasoning) && reasoning > 0) out.reasoning = reasoning;
  return out;
}

// 本章累计 usage 不含 reasoning：输出的费用已经算在 completion 里。
function addUsage(total, u, requests) {
  total.requests += requests;
  total.promptHit += u.promptHit;
  total.promptMiss += u.promptMiss;
  total.completion += u.completion;
}

function sumUsage(a, b) {
  const sum = {
    promptHit: a.promptHit + b.promptHit,
    promptMiss: a.promptMiss + b.promptMiss,
    completion: a.completion + b.completion,
  };
  const reasoning = (a.reasoning || 0) + (b.reasoning || 0);
  if (reasoning > 0) sum.reasoning = reasoning;
  return sum;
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

// 碎片结果：范围被另一条起点更靠前的结果完全盖住的结果。返回 Map（碎片 id -> 盖住它的结果 id），按碎片的起点排序。
// 正确分段出来的段落互不重叠，出现这种情况，是因为分析某一段时侧边栏拿到的页不全，把一个跨页段落从页首切开了，
// 后半截被当成完整段落分析、存下了结果（v0.25 以前页序号算错，第二页页首就会这样）；之后前一页加载回来，
// 整段从更前面开始又分析了一次，盖住了那半截。正文上画线是按结果存下的范围画的，不清掉的话，那半截会一直按
// 只看到半截时的判断画（比如被判成可跳过、变灰）。
// 只看 start、end 都是有限数的结果。盖住它的结果不止一条时，取结束位置最靠后的那条。
// 部分重叠（起点在前一条里面、终点在外面）不算，两条都留着。
export function coveredResults(results) {
  const rows = Object.entries(results && typeof results === 'object' ? results : {})
    .filter(([, r]) => r && Number.isFinite(r.start) && Number.isFinite(r.end))
    .map(([id, r]) => ({ id, start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out = new Map();
  let widest = null; // 已经看过的（起点更靠前的）结果里，结束位置最靠后的那条
  for (const row of rows) {
    if (widest && widest.start < row.start && widest.end >= row.end) {
      out.set(row.id, widest.id);
      continue;
    }
    if (!widest || row.end > widest.end) widest = row;
  }
  return out;
}

// 删掉 session 里的碎片结果（见 coveredResults），直接修改 session，返回删掉的 id 数组（按起点排序），没有碎片时是空数组。
// 引用了碎片的要点和本章清单，出处改成盖住它的那段（去重）；小节重点里选在碎片上的句子去掉，
// 那句的 3 级划线本来就记在碎片的结果里，跟着一起删了。调用方负责保存。
export function dropCoveredResults(session) {
  const covered = coveredResults(session && session.results);
  if (covered.size === 0) return [];
  for (const id of covered.keys()) delete session.results[id];
  const remap = (ids) => [...new Set(ids.map((id) => covered.get(id) || id))];
  for (const kp of Array.isArray(session.keyPoints) ? session.keyPoints : []) {
    if (kp && Array.isArray(kp.ids)) kp.ids = remap(kp.ids);
  }
  const items = session.checklist && Array.isArray(session.checklist.checklist) ? session.checklist.checklist : [];
  for (const item of items) {
    if (item && Array.isArray(item.paragraphIds)) item.paragraphIds = remap(item.paragraphIds);
  }
  for (const rec of Object.values(session.sectionTops && typeof session.sectionTops === 'object' ? session.sectionTops : {})) {
    if (rec && Array.isArray(rec.picks)) rec.picks = rec.picks.filter((pk) => !(Array.isArray(pk) && covered.has(pk[0])));
  }
  return [...covered.keys()];
}

function cleanTexts(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string'))];
}

function unitsOf(p) {
  return Array.isArray(p.units) ? p.units : [];
}

// 划线句的类型：span 的第三项。缺失或不是已知类型时按 claim 处理（和内容脚本画线的规则一致）。
function markTypeOf(span) {
  return MARK_TYPE_IDS.includes(span[2]) ? span[2] : 'claim';
}

// 划线句的重要度：span 的第四项，1、2、3。缺失或不是这三个值时按 2 处理（和 mark-select.js、内容脚本一致）。
function markLevelOf(span) {
  return span[3] === 1 || span[3] === 3 ? span[3] : 2;
}

// 一个段落里被划线的句子，给侧边栏卡片显示用，返回 [{ type, level, text }]。marks 为空时返回空数组。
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
    if (text) out.push({ type: markTypeOf(span), level: markLevelOf(span), text });
  }
  return out;
}

// 不是正文论述的 label：小标题和练习题。不计入划线预算的分母、不选重点句。
function isNonProseLabel(label) {
  return label === 'heading' || label === 'exercise';
}

// 一章已有结果里 label 为 exercise 的段落 id。要点和清单用它排除只出自练习题的条目。
function exerciseIdsOf(results) {
  return Object.entries(results || {})
    .filter(([, r]) => r && r.label === 'exercise')
    .map(([id]) => id);
}

// 汇总一章的分析结果，给设置页里的"调试信息"用。
// 返回 { analyzed, byLabel, byMark, byLevel, skippable, keyChars, chars, ratio }：
//   analyzed：有结果的段落数；byLabel：各类段落数；skippable：可跳过的段落数
//   byMark：{ claim, method, fact }，各类划线句的数量，按 spans 计，缺 type 或 type 未知的算 claim
//   byLevel：{ 1, 2, 3 }，各重要度的划线句数量，按 spans 计，缺 level 或 level 不是 1、2、3 的算 2
//   keyChars、chars：候选划线字数合计（模型给出的全部划线句）、正文字数合计，只统计带 chars 字段的结果（旧结果没有）。
//     label 为 heading（模型认出来的小标题）或 exercise（练习题）的结果不算正文论述，不计入 chars，
//     和选句时不把它们算进划线预算保持一致；它们仍然计入 analyzed 和 byLabel，调试信息里能看到"小标题 N"、"练习题 N"。
//   ratio：候选划线占比 keyChars / chars，chars 合计为 0 时是 null。这只是模型给出的候选，
//     实际画出来的占比还要经过 mark-select.js 按设置里的比例选句，由侧边栏另算。
export function summarizeResults(results) {
  const out = { analyzed: 0, byLabel: {}, byMark: {}, byLevel: { 1: 0, 2: 0, 3: 0 }, skippable: 0, keyChars: 0, chars: 0, ratio: null };
  for (const id of LABEL_IDS) out.byLabel[id] = 0;
  for (const id of MARK_TYPE_IDS) out.byMark[id] = 0;
  for (const r of Object.values(results || {})) {
    if (!r || typeof r !== 'object') continue;
    out.analyzed += 1;
    if (Object.hasOwn(out.byLabel, r.label)) out.byLabel[r.label] += 1;
    if (r.skippable === true) out.skippable += 1;
    if (Array.isArray(r.spans)) {
      for (const span of r.spans) {
        if (!Array.isArray(span)) continue;
        out.byMark[markTypeOf(span)] += 1;
        out.byLevel[markLevelOf(span)] += 1;
      }
    }
    if (Number.isFinite(r.chars) && !isNonProseLabel(r.label)) {
      out.chars += r.chars;
      out.keyChars += Number.isFinite(r.keyChars) ? r.keyChars : 0;
    }
  }
  if (out.chars > 0) out.ratio = out.keyChars / out.chars;
  return out;
}

// 选出这一轮要分析的段落：
// 正文段落、还没有结果、失败次数不到上限、不是半截开头、没有被起点更靠前的结果完全盖住（见 sections.js 的 coveredByResult）；
// includeTrailing 为 false 时，再排除半截结尾（最后一段可能还没加载完）。
export function selectCandidates(session, paragraphs, { includeTrailing = false, maxFailures = ANALYZE.maxFailures } = {}) {
  return (paragraphs || []).filter(
    (p) =>
      p.kind === 'text' &&
      !Object.hasOwn(session.results, p.id) &&
      (session.failures[p.id] || 0) < maxFailures &&
      !p.partialStart &&
      (includeTrailing || !p.partialEnd) &&
      !coveredByResult(p, session.results),
  );
}

// 贪心分批：按顺序往当前批里放，放不下就另起一批。规则见 planBatches。
function greedyBatches(paragraphs, candidateIds, maxChars, maxParagraphs) {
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

// 分批。paragraphs 是章节全部段落（含标题），candidateIds 是要分析的段落 id。
// 每批的正文字数不超过 maxChars、段数不超过 maxParagraphs（标题不计），
// 单段超过上限时自己成一批。标题放进它后面第一个入选段落所在的批次，作为上下文。
//
// 先按这些上限贪心切一遍（greedy），只有一批或没有时就是结果。切成两批以上时再均分一次：
// 贪心总是先碰到上限，比如 34 段切成 30 加 4，4 段的小批次也带一份后文参考、单独出一组要点和术语，上下文最少。
// 均分是用更小的上限再贪心切一遍，批数不超过 greedy 的批数 n，各批大小接近（34 段切成 17 加 17）：
//   段数上限取 min(maxParagraphs, ceil(总段数 / n))；
//   字数上限取 min(maxChars, ceil(总字数 / n) + 最长一段的字数)。
// 字数上限里要加上最长一段：一批在放下一段会超过上限时关闭，所以按字数关闭的每一批，字数都大于 上限 减 最长一段，
// 也就是大于 总字数 / n，这样的批最多 n - 1 个，加上最后一批，批数不会超过 n。单段超过上限自己成一批的规则不变（贪心里已有）。
// 段数和字数两个上限交替起作用时，这个推导不成立，可能多出一批，这时不用均分的结果，仍用 greedy，保证批数不会比以前多。
export function planBatches(paragraphs, candidateIds, { maxChars, maxParagraphs = ANALYZE.maxBatchParagraphs }) {
  const greedy = greedyBatches(paragraphs, candidateIds, maxChars, maxParagraphs);
  if (greedy.length <= 1) return greedy;
  const n = greedy.length;
  const texts = greedy.flat().filter((p) => p.kind !== 'heading');
  const totalChars = texts.reduce((sum, p) => sum + p.text.length, 0);
  const longest = texts.reduce((max, p) => Math.max(max, p.text.length), 0);
  const even = greedyBatches(
    paragraphs,
    candidateIds,
    Math.min(maxChars, Math.ceil(totalChars / n) + longest),
    Math.min(maxParagraphs, Math.ceil(texts.length / n)),
  );
  return even.length <= n ? even : greedy;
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

// 这一批后面紧接着的原文，给模型判断这一批最后几段时参考，不分析、不输出结果。
// 从 items 最后一项在 paragraphs 里的位置往后，依次取 kind 为 text 或 heading 的段落（别的类型跳过），
// 累计字数（text.length，标题也算）不超过 maxChars；放不下的那一段截成剩余字数、后面加"……"；剩余字数为 0 就停。
// 找不到 items 最后一项、它后面没有内容、maxChars 不是正数时返回空。
// 返回 { context: [{ kind, text }], chars }，chars 是后文占用的字数，不含截断时加的省略号。
export function contextAfter(paragraphs, items, maxChars = ANALYZE.contextChars) {
  const out = { context: [], chars: 0 };
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  const last = Array.isArray(items) && items.length > 0 ? items[items.length - 1] : null;
  if (!last || !(maxChars > 0)) return out;
  let at = list.indexOf(last);
  if (at < 0) at = list.findIndex((p) => p && p.id === last.id);
  if (at < 0) return out;
  let left = maxChars;
  for (let i = at + 1; i < list.length && left > 0; i++) {
    const p = list[i];
    if (!p || (p.kind !== 'text' && p.kind !== 'heading') || typeof p.text !== 'string' || p.text.length === 0) continue;
    if (p.text.length <= left) {
      out.context.push({ kind: p.kind, text: p.text });
      out.chars += p.text.length;
      left -= p.text.length;
      continue;
    }
    // 放不下：截成剩余字数。不要把一个代理对（emoji 之类）从中间切开
    let cut = left;
    const code = p.text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut > 0) {
      out.context.push({ kind: p.kind, text: `${p.text.slice(0, cut)}……` });
      out.chars += cut;
    }
    break;
  }
  return out;
}

export function createAnalyzer({
  bookKey,
  bookTitle,
  client,
  storage,
  now = () => Date.now(),
  getSettings = () => DEFAULT_SETTINGS,
  onChange = () => {},
  onTrace = () => {},
}) {
  const sessions = new Map(); // chapterId -> session（内存缓存，与存储保持一致）
  const flows = new Map(); // chapterId -> { promise, rerun, inflight, sectionInflight, queued }
  let termsCache = null; // 整本书的术语缓存 { items: [{ term, explain, chapterId, at, aliases? }] }，第一次用到时才从存储读
  let termsLoading = null;

  function getFlow(chapterId) {
    let flow = flows.get(chapterId);
    if (!flow) {
      flow = { promise: null, rerun: null, inflight: new Set(), sectionInflight: new Set(), queued: new Set() };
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
    // 以前存下的碎片结果（见 coveredResults）读入时就清掉，并且写回存储：正文上的画线读的是存储里的结果，只改内存不够。
    const dropped = dropCoveredResults(session);
    if (dropped.length) {
      traceDropped(chapterId, dropped);
      await persist(session);
    }
    return session;
  }

  // 清掉碎片结果时在调试日志里记一条操作，只写段落 id，不含正文。
  function traceDropped(chapterId, ids) {
    trace({ type: 'action', name: '清掉碎片结果', detail: `${chapterId}：${ids.join('、')}（被起点更靠前的整段结果盖住）` });
  }

  // 把 name 记成术语 item 的别名，返回是否记上了。和 item 已有的某个写法匹配键相同（只差末尾括号或大小写）时不记。
  // 没有别名的术语不带 aliases 字段。
  function addAlias(item, name) {
    const key = termKey(name);
    if (!key) return false;
    const aliases = Array.isArray(item.aliases) ? item.aliases : [];
    if ([item.term, ...aliases].some((n) => termKey(n) === key)) return false;
    item.aliases = [...aliases, name];
    return true;
  }

  // 把存储里的术语缓存整理成 { items, merged }：丢掉坏条目；宽松键（termLooseKey）相同的几条合并成一条，
  // 保留最早的那条和它的解释，后面几条的写法记成它的别名。merged 是合并掉的条数。
  // v0.27 以前按匹配键去重，"有限的理性"和"有限理性"这样只差一个字的写法会各存一条、各有解释。
  function normalizeTerms(stored) {
    const raw = stored && typeof stored === 'object' && Array.isArray(stored.items) ? stored.items : [];
    const items = [];
    const byLoose = new Map();
    let merged = 0;
    for (const t of raw) {
      if (!t || typeof t.term !== 'string' || !t.term || typeof t.explain !== 'string' || !t.explain) continue;
      const aliases = Array.isArray(t.aliases) ? t.aliases.filter((a) => typeof a === 'string' && a) : [];
      const loose = termLooseKey(t.term);
      const same = byLoose.get(loose);
      if (same) {
        for (const name of [t.term, ...aliases]) addAlias(same, name);
        merged += 1;
        continue;
      }
      const item = {
        term: t.term,
        explain: t.explain,
        chapterId: typeof t.chapterId === 'string' ? t.chapterId : '',
        at: Number.isFinite(t.at) ? t.at : 0,
      };
      for (const a of aliases) addAlias(item, a);
      byLoose.set(loose, item);
      items.push(item);
    }
    return { items: items.length > ANALYZE.maxTerms ? items.slice(items.length - ANALYZE.maxTerms) : items, merged };
  }

  // 把术语缓存读进内存，同一个 analyzer 里只读一次：并发的两个章节流程共用这一份内存数据。
  // 读入时合并了重复的术语，就写回存储，并在调试日志里记一条。
  async function loadTerms() {
    if (termsCache) return termsCache.items;
    if (!termsLoading) {
      termsLoading = (async () => {
        const stored = await storage.get(termsKey(bookKey));
        if (termsCache) return;
        const { items, merged } = normalizeTerms(stored);
        termsCache = { items };
        if (merged > 0) {
          trace({ type: 'action', name: '合并重复术语', detail: `合并了 ${merged} 条写法不同的重复术语` });
          // 写回失败不影响这次使用：内存里已经合并好，下次有新术语写存储时会一起写回。
          await persistTerms().catch((err) => console.warn('[dra] 写回合并后的术语缓存失败', err));
        }
      })().finally(() => {
        termsLoading = null;
      });
    }
    await termsLoading;
    return termsCache.items;
  }

  async function persistTerms() {
    await storage.set(termsKey(bookKey), { items: termsCache.items });
  }

  // 把新术语追加进内存里的缓存（调用前缓存必须已经读进来），返回是否有变化。
  // 一个术语整本书只解释一次：宽松键（termLooseKey）已经在缓存里的不再新加一条。写法和那一条已有的写法都不同时
  // （比如多了或少了一个"的"），记成它的别名，解释仍是最早的那条；之后正文里出现这个写法，侧边栏也显示这一条，
  // 列给模型的"已解释过的术语"里也有这个写法。超过上限时丢弃最旧的。
  function addTerms(chapterId, terms) {
    const byLoose = new Map(termsCache.items.map((t) => [termLooseKey(t.term), t]));
    let changed = false;
    for (const t of terms) {
      const loose = termLooseKey(t.term);
      if (!loose) continue;
      const same = byLoose.get(loose);
      if (same) {
        if (addAlias(same, t.term)) changed = true;
        continue;
      }
      const item = { term: t.term, explain: t.explain, chapterId, at: now() };
      byLoose.set(loose, item);
      termsCache.items.push(item);
      changed = true;
    }
    const over = termsCache.items.length - ANALYZE.maxTerms;
    if (over > 0) termsCache.items.splice(0, over);
    return changed;
  }

  // 已被 clearChapter 清掉的会话不再写回存储。
  function isStale(session) {
    return sessions.get(session.chapterId) !== session;
  }

  // 高亮只需要 start、end、label、skippable、batch、spans（[start, end, type, level] 的数组）。
  // batch 是这个结果由第几批请求写入的，选句按批分组（mark-select.js）；没有 batch 的旧结果不写这个字段。
  function compactResults(session) {
    const out = {};
    for (const [id, r] of Object.entries(session.results)) {
      out[id] = {
        start: r.start,
        end: r.end,
        label: r.label,
        skippable: r.skippable,
        ...(Number.isFinite(r.batch) ? { batch: r.batch } : {}),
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

  // 通知调用方。回调出错不能影响分析流程。
  function trace(event) {
    try {
      onTrace(event);
    } catch (err) {
      console.warn('[dra] onTrace 回调出错', err);
    }
  }

  // results：这次请求实际写进结果的段落数，只给跟踪事件用，不写进存储里的批次日志。
  function pushLog(session, entry, results = 0) {
    session.batches.push({ at: now(), ...entry });
    if (session.batches.length > ANALYZE.maxBatchLogs) {
      session.batches.splice(0, session.batches.length - ANALYZE.maxBatchLogs);
    }
    trace({
      type: 'request-end',
      chapterId: session.chapterId,
      kind: entry.kind || 'batch',
      ms: entry.ms ?? 0,
      paragraphs: entry.paragraphs ?? 0,
      chars: entry.chars ?? 0,
      contextChars: entry.contextChars ?? 0,
      usage: entry.usage,
      ok: entry.ok === true,
      error: entry.error ?? null,
      sections: entry.sections ?? 0,
      tops: entry.tops ?? 0,
      results,
    });
  }

  // 请求发出之前通知。pageIds 是这些段落 pageIds 的并集，按出现顺序去重。
  function traceRequestStart(session, kind, { texts = [], chars = 0, contextChars = 0, supplement = false, sections = 0 } = {}) {
    const pageIds = [];
    for (const p of texts) {
      for (const id of Array.isArray(p.pageIds) ? p.pageIds : []) if (!pageIds.includes(id)) pageIds.push(id);
    }
    trace({
      type: 'request-start',
      kind,
      chapterId: session.chapterId,
      paragraphIds: texts.map((p) => p.id),
      pageIds,
      chars,
      contextChars,
      supplement,
      sections,
    });
  }

  // 请求发出之后会话被清除了，结果丢弃：没有批次日志，补一条结束通知，免得时间线上的请求一直没有结束。
  function traceDiscarded(session, kind, call) {
    trace({
      type: 'request-end',
      chapterId: session.chapterId,
      kind,
      ms: call.ms,
      paragraphs: 0,
      chars: 0,
      contextChars: 0,
      usage: call.usage,
      ok: false,
      error: '本章缓存已被清除，结果丢弃',
      sections: 0,
      tops: 0,
      results: 0,
    });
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

  // 现在可以请模型选重点的小节，最多 ANALYZE.maxSectionsPerBatch 节，多出的留到下一次。
  //   ctx：{ paragraphs, chapterEnd }，paragraphs 是整章的段落（含标题），chapterEnd 表示这一章已经读完（最后一节也算结束）。
  //   batchIds：这一批正要发送的正文段落 id；单独的小节重点请求没有批次，传空数组。
  // 段落都已经有结果、而且全是练习题（或模型认出来的小标题）的小节没有可选的重点句（练习题不选），
  // 不列给模型，直接按"没有重点"记进 session.sectionTops：免得章末的练习小节为了拿回空数组单独发一次请求，
  // 或者占掉批次里列小节的名额。这一步会改 session，由调用方负责保存。
  function readyFor(session, ctx, batchIds) {
    const ready = readySections(ctx.paragraphs, {
      results: session.results,
      failures: session.failures,
      maxFailures: ANALYZE.maxFailures,
      done: session.sectionTops,
      batchIds,
      chapterEnd: ctx.chapterEnd,
      maxChars: ANALYZE.sectionMaxChars,
    });
    const listed = [];
    for (const s of ready) {
      const nonProseOnly =
        s.ids.length > 0 &&
        s.ids.every((id) => Object.hasOwn(session.results, id) && isNonProseLabel(session.results[id].label));
      if (nonProseOnly) {
        session.sectionTops[s.id] = { picks: [], at: now() };
        continue;
      }
      if (listed.length < ANALYZE.maxSectionsPerBatch) listed.push(s);
    }
    return listed;
  }

  // 把 sectionTop 里的一句标成 3 级，返回是否真的标上了：
  //   1. 这一段的 marks 里有同样编号的一项：把它和对应的 span 的重要度都改成 3（marks 和 spans 一一对应）；
  //   2. 没有这一项，但是段落的单元可以从 paragraphs 里拿到、编号在范围内、而且这一段不可跳过：
  //      插入一个新的 mark { n, type: 'claim', level: 3 } 和对应的 span，按编号排序，keyChars 同步增加；
  //   3. 都不满足就忽略。
  // 第 2 种情况用的是现在的单元，所以要求段落的字数和分析时记下的 chars 相同：段落末尾如果在分析之后又加载变长了，
  // 切出来的单元可能和模型当时看到的编号对不上，这时不插入，免得标到相邻的一句。
  function applyPick(session, byId, id, n) {
    const r = Object.hasOwn(session.results, id) ? session.results[id] : null;
    if (!r) return false;
    const marks = Array.isArray(r.marks) ? r.marks : [];
    const spans = Array.isArray(r.spans) ? r.spans : [];
    if (marks.length !== spans.length) return false;
    const at = marks.findIndex((m) => m && m.n === n);
    if (at >= 0) {
      marks[at].level = 3;
      spans[at] = [spans[at][0], spans[at][1], spans[at][2], 3];
      return true;
    }
    if (r.skippable !== false) return false;
    const p = byId.get(id);
    if (!p || !Number.isFinite(r.chars) || Array.from(p.text).length !== r.chars) return false;
    const unit = unitsOf(p)[n - 1];
    if (!unit) return false;
    let i = marks.findIndex((m) => m.n > n);
    if (i < 0) i = marks.length;
    marks.splice(i, 0, { n, type: 'claim', level: 3 });
    spans.splice(i, 0, [unit.start, unit.end, 'claim', 3]);
    r.marks = marks;
    r.spans = spans;
    r.keyChars = (Number.isFinite(r.keyChars) ? r.keyChars : 0) + Array.from(unit.text).length;
    return true;
  }

  // 应用一次请求里的 sectionTop，并把这次列出的所有小节记进 session.sectionTops（模型什么也没给也是结论，之后不再列）。
  // picks 是 validateSectionTop 的结果。记录里的 picks 只放真正标上了的句子。返回标上的句数。
  function applySectionTops(session, ctx, listed, picks) {
    // 模型认出来的小标题（结果的 label 为 heading）和练习题（label 为 exercise）不是正文论述：小节名单是批次发出之前列的，
    // 和它们同批的段落当时还没有结果，所以它们可能还在某个小节的 ids 里，模型也可能把重点句选在它们上面。
    // 它们的 skippable 是 false、marks 为空，不排除的话 applyPick 会往里插入一句 3 级划线，
    // 所以这里不收它们，选在它们上面的重点句一律忽略（练习题不选重点句）。
    const isNonProse = (id) => Object.hasOwn(session.results, id) && isNonProseLabel(session.results[id].label);
    const byId = new Map(ctx.paragraphs.filter((p) => p && p.kind === 'text' && !isNonProse(p.id)).map((p) => [p.id, p]));
    let tops = 0;
    for (const s of listed) {
      const applied = [];
      for (const pk of picks) {
        if (pk.section === s.id && applyPick(session, byId, pk.id, pk.n)) applied.push([pk.id, pk.n]);
      }
      tops += applied.length;
      session.sectionTops[s.id] = { picks: applied, at: now() };
    }
    return tops;
  }

  async function processBatch(session, flow, items, isSupplement, ctx) {
    if (isStale(session)) return;
    const texts = items.filter((p) => p.kind !== 'heading');
    const ids = texts.map((p) => p.id);
    const chars = texts.reduce((sum, p) => sum + p.text.length, 0);
    // 每段的单元数，用来限定模型返回的 key 里的编号。没有 units 的段落按 0 个单元处理。
    const unitCounts = Object.fromEntries(texts.map((p) => [p.id, unitsOf(p).length]));
    // 整本书里已经解释过、并且出现在本批正文里的术语，列在这一批的 user 消息里（不进 SYSTEM_PROMPT，保证前缀固定）
    await loadTerms();
    if (isStale(session)) return; // 等术语缓存的时候这一章被清掉了
    // 列的是正文里实际出现的写法（别名出现时列别名），模型才认得出来。
    const knownTerms = termNamesInText(termsCache.items, texts.map((p) => p.text).join('\n')).slice(0, ANALYZE.maxKnownTerms);
    // 已经结束、段落都有着落的小节（本批的段落算有着落）一起列在这一批的消息里，模型在 sectionTop 里给出重点句。
    // 拆半重试时每一半重新计算：只有这一半的段落算有着落，另一半的段落还没有结果。
    const listed = readyFor(session, ctx, ids);
    // 后文参考：这一批后面紧接着的原文。补充轮没有（它们是读者先读到的内容，后面接的是已经分析过的段落）。
    // knownTerms 仍然只按本批正文算，不含后文。拆半重试时每一半各自算：前一半的后文就是后一半的开头。
    const { context, chars: contextChars } = isSupplement ? { context: [], chars: 0 } : contextAfter(ctx.paragraphs, items);
    const userContent = buildBatchMessage({
      bookTitle: session.bookTitle,
      chapterId: session.chapterId,
      paragraphs: items,
      isFirstTurn: session.messages.length === 0,
      isSupplement,
      knownTerms,
      sections: listed.map((s) => ({ heading: s.heading, ids: s.ids })),
      context,
    });
    const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...session.messages, { role: 'user', content: userContent }];

    flow.inflight = new Set(ids);
    flow.sectionInflight = new Set(listed.map((s) => s.id));
    onChange(session.chapterId);

    traceRequestStart(session, 'batch', { texts, chars, contextChars, supplement: isSupplement, sections: listed.length });
    let call;
    try {
      call = await callModel(messages);
    } catch (err) {
      // 接口或网络错误：不算这些段落的失败，否则 key 填错时每个段落会白白用掉两次机会。
      pushLog(session, { ms: 0, paragraphs: ids.length, chars, contextChars, usage: usageOf(null), ok: false, error: errorText(err), sections: listed.length, tops: 0 });
      await persist(session);
      throw err;
    }
    if (isStale(session)) {
      traceDiscarded(session, 'batch', call);
      return;
    }

    const { resp, parsed } = call;
    countUsage(session, call);
    // sections 是这一次请求里列出了几个小节，tops 是应用了几句重点句（成功时在下面改），contextChars 是后文的字数
    const logBase = { ms: call.ms, paragraphs: ids.length, chars, contextChars, usage: call.usage, sections: listed.length, tops: 0 };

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
      for (const half of halves) await processBatch(session, flow, half, isSupplement, ctx);
      return;
    }

    if (!parsed.ok) {
      markFailed(session, ids);
      const error = parsed.error === 'empty' ? '返回内容为空' : '返回内容不是合法的 json';
      pushLog(session, { ...logBase, ok: false, error });
      await persist(session);
      return;
    }

    // 模型常会让要点引用前面批次的段落，这些 id 也算有效（此时本批的结果还没写进 session.results）。
    // 前面批次里的练习题 id 一并传入：只出自练习题的要点要丢弃（本批的练习题由 validateBatch 自己从结果里认）。
    const v = validateBatch(parsed.value, ids, unitCounts, Object.keys(session.results), listed, exerciseIdsOf(session.results));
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
    // 同一次成功请求写入的段落同属一批。请求被截断后拆成两半重试时，两半各是一次成功请求，各算一批。
    session.batchSeq += 1;
    const batch = session.batchSeq;
    for (const id of okIds) {
      const p = byId.get(id);
      const r = v.results[id];
      // marks 是 [{ n, type, level }]，按 n 升序。spans：每个 mark 对应单元的 [start, end, type, level]（start、end 是字节 offset）。
      // chars 和 keyChars 按同一种方式计字（码点数），后者是划线单元的字数合计，前者是整段正文的字数。
      const units = unitsOf(p);
      const spans = r.marks.map(({ n, type, level }) => [units[n - 1].start, units[n - 1].end, type, level]);
      const keyChars = r.marks.reduce((sum, { n }) => sum + Array.from(units[n - 1].text).length, 0);
      session.results[id] = {
        start: p.start,
        end: p.end,
        label: r.label,
        skippable: r.skippable,
        summary: r.summary,
        reason: r.reason,
        batch,
        marks: r.marks,
        spans,
        chars: Array.from(p.text).length,
        keyChars,
      };
    }
    markFailed(session, v.missing);
    mergeKeyPoints(session.keyPoints, v.keyPoints);
    // 这一批的整段可能盖住了以前存下的碎片结果（见 coveredResults），一起清掉。放在应用 sectionTop 之前：
    // 选在碎片上的重点句找不到结果，自然不会标上。
    const dropped = dropCoveredResults(session);
    if (dropped.length) traceDropped(session.chapterId, dropped);
    if (addTerms(session.chapterId, v.terms)) await persistTerms();
    // 本批的结果写完之后再应用 sectionTop：重点句可能在本批的段落里，也可能在前面批次的段落里（改的是前面那一批的结果）。
    // 本批缺失的段落（v.missing）下次重试时，它所在的小节已经记为处理过，不会再选；缺失很少见，不为它特殊处理。
    // 列出了小节、但返回里整个没有 sectionTop 数组：模型多半是漏写了这个键，不是认为这些小节没有重点，
    // 所以不记为处理过，只记一次失败，下一批再列出来。给了空数组才算"没有重点"。
    let tops = 0;
    let note = v.missing.length ? `有 ${v.missing.length} 段缺失，下次重试` : null;
    if (listed.length > 0 && !Array.isArray(parsed.value && parsed.value.sectionTop)) {
      countSectionFailures(session, listed);
      note = note ? `${note}；返回里没有 sectionTop 数组` : '返回里没有 sectionTop 数组，下次再列出这些小节';
    } else {
      tops = applySectionTops(session, ctx, listed, v.sectionTop);
    }
    pushLog(session, { ...logBase, tops, ok: true, error: note }, okIds.length);
    await persist(session);
  }

  // 单独的小节重点请求：这一轮没有批次可以捎带，但还有已经结束的小节没处理（典型情况是章节切换时，
  // 最后一节因为章节结束才算结束，而这时已经没有待分析的段落；另一种是小节里个别段落失败次数用完才算有着落）。
  // 前提是已经有对话历史。请求追加进 session.messages，和批次一样保证缓存前缀连续。
  // 失败（空内容、被截断、不是合法 json、没有 sectionTop 数组）时，这次列出的小节各记一次 sectionTopFailures，
  // 达到 ANALYZE.maxFailures 次后按"没有重点"记进 sectionTops，不再重试。
  // 接口或网络错误同批次一样向上抛、不计失败次数，否则 key 填错时两次机会会白白用完。
  // 每次 runOnce 最多发一次，最多列 ANALYZE.maxSectionsPerBatch 节。
  // 列出的小节这次没有拿到 sectionTop：各记一次失败，达到 ANALYZE.maxFailures 次后按"没有重点"记进 sectionTops。
  // 没到上限的小节不记进 sectionTops，下一批或下一次单独请求会再列出它们。
  function countSectionFailures(session, listed) {
    for (const s of listed) {
      const n = (session.sectionTopFailures[s.id] || 0) + 1;
      session.sectionTopFailures[s.id] = n;
      if (n >= ANALYZE.maxFailures) session.sectionTops[s.id] = { picks: [], at: now() };
    }
  }

  async function sectionTopRequest(session, flow, ctx) {
    if (isStale(session) || session.messages.length === 0) return;
    const doneBefore = Object.keys(session.sectionTops).length;
    const listed = readyFor(session, ctx, []);
    if (listed.length === 0) {
      // readyFor 可能刚把只有练习题的小节记成"没有重点"，存下来，侧边栏的"本节重点"随之更新
      if (Object.keys(session.sectionTops).length !== doneBefore) await persist(session);
      return;
    }
    const userContent = buildSectionTopMessage(listed.map((s) => ({ heading: s.heading, ids: s.ids })));
    const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...session.messages, { role: 'user', content: userContent }];

    flow.inflight = new Set();
    flow.sectionInflight = new Set(listed.map((s) => s.id));
    onChange(session.chapterId);

    traceRequestStart(session, 'section', { sections: listed.length });
    let call;
    try {
      call = await callModel(messages);
    } catch (err) {
      pushLog(session, { kind: 'section', ms: 0, paragraphs: 0, chars: 0, usage: usageOf(null), ok: false, error: errorText(err), sections: listed.length, tops: 0 });
      await persist(session);
      throw err;
    }
    if (isStale(session)) {
      traceDiscarded(session, 'section', call);
      return;
    }
    countUsage(session, call);

    const { resp, parsed } = call;
    const logBase = { kind: 'section', ms: call.ms, paragraphs: 0, chars: 0, usage: call.usage, sections: listed.length };
    let error = null;
    if (resp.finishReason === 'length') error = '输出被截断（finish_reason=length）';
    else if (!parsed.ok) error = parsed.error === 'empty' ? '返回内容为空' : '返回内容不是合法的 json';
    else if (!parsed.value || !Array.isArray(parsed.value.sectionTop)) error = '返回里没有 sectionTop 数组';
    if (error) {
      countSectionFailures(session, listed);
      pushLog(session, { ...logBase, tops: 0, ok: false, error });
      await persist(session);
      return;
    }
    session.messages.push({ role: 'user', content: userContent }, { role: 'assistant', content: resp.content });
    const tops = applySectionTops(session, ctx, listed, validateSectionTop(parsed.value.sectionTop, listed));
    pushLog(session, { ...logBase, tops, ok: true, error: null });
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
  // holdLastPage 为 true 且 includeTrailing 不为 true 时，本章已加载的最后一页上、又不在 visiblePageIds 上的候选段落
  // 这一轮先不分析（留后），它们成为最后一批的后文。
  async function runOnce(chapterId, paragraphs, includeTrailing, flow, { holdLastPage = false, visiblePageIds = [] } = {}) {
    const session = await loadSession(chapterId);
    const settings = getSettings() || {};
    const maxChars = Number(settings.maxBatchChars) > 0 ? Number(settings.maxBatchChars) : DEFAULT_SETTINGS.maxBatchChars;

    await syncRanges(session, paragraphs);
    let candidates = selectCandidates(session, paragraphs, { includeTrailing });
    let heldCount = 0;
    if (holdLastPage === true && includeTrailing !== true) {
      const held = heldIds(paragraphs, candidates, visiblePageIds);
      heldCount = held.size;
      if (held.size > 0) candidates = candidates.filter((p) => !held.has(p.id));
    }
    // includeTrailing 为 true 表示这一章读完了（章节切换、生成清单）：最后一节也算结束，可以选重点
    const ctx = { paragraphs, chapterEnd: includeTrailing === true };

    // 比已有结果里最小的 start 还靠前的段落是补充轮（用户往回翻页时出现），单独成批，不与正常段落混批。
    // 还没有任何结果时没有"前面已发送的内容"，全部按正常段落处理。
    const starts = Object.values(session.results).map((r) => r.start);
    const minStart = starts.length ? Math.min(...starts) : -Infinity;
    const groups = [
      { isSupplement: true, ids: new Set(candidates.filter((p) => p.start < minStart).map((p) => p.id)) },
      { isSupplement: false, ids: new Set(candidates.filter((p) => p.start >= minStart).map((p) => p.id)) },
    ];

    // 这一轮排上的全部段落（留后的不算），包括还没发出的批次。flow.inflight 只是正在请求的这一批，
    // 侧边栏判断要不要补齐时要把整轮都算作已经覆盖，不能拿它代替。这一轮结束（包括出错中止）后清空。
    flow.queued = new Set(candidates.map((p) => p.id));
    // 两组的批次先全部算好再依次发送：开始通知里要报这一轮计划的批数
    const plans = groups.map((group) =>
      group.ids.size === 0 ? [] : planBatches(paragraphs, group.ids, { maxChars, maxParagraphs: ANALYZE.maxBatchParagraphs }),
    );
    trace({
      type: 'round-start',
      chapterId,
      candidates: candidates.length,
      held: heldCount,
      includeTrailing: includeTrailing === true,
      holdLastPage: holdLastPage === true,
      supplement: groups[0].ids.size,
      batches: plans.reduce((n, batches) => n + batches.length, 0),
    });
    let error = null;
    try {
      for (let g = 0; g < groups.length; g++) {
        for (const batch of plans[g]) {
          if (isStale(session)) return { error: null };
          await processBatch(session, flow, batch, groups[g].isSupplement, ctx);
        }
      }
      // 所有批次都跑完、没有接口错误，而且还有已经结束的小节没处理：单独请求一次。没有待分析段落时也要检查。
      await sectionTopRequest(session, flow, ctx);
    } catch (err) {
      error = errorText(err);
      return { error };
    } finally {
      flow.inflight = new Set();
      flow.sectionInflight = new Set();
      flow.queued = new Set();
      trace({ type: 'round-end', chapterId, error });
    }
    return { error: null };
  }

  // 分析这一章还没分析的段落。返回的 Promise 在整个流程（包括排队的 rerun）结束后才完成，
  // 完成值是 { runs, error }。同一章同一时间只跑一个流程，运行中再次调用只设一个 rerun 标记，
  // 用最新传入的段落在当前流程结束后再跑一次；中途有接口错误则不再 rerun。
  //   includeTrailing：最后一段（可能还没加载完）也分析，章节切换和生成清单时用。
  //   holdLastPage：本章已加载的最后一页上、又不在可见页上的候选段落先不分析（留后）。
  //   visiblePageIds：当前可见页，留后时不碰这些页上的段落。
  // 运行中多次调用合并成一个 rerun：paragraphs 和 visiblePageIds 用最新的，includeTrailing 任何一次为 true 就是 true，
  // holdLastPage 任何一次为 false 就是 false（只要有一次要求不留后，这一轮就不留）。
  function analyzePending(chapterId, paragraphs, { includeTrailing = false, holdLastPage = false, visiblePageIds = [] } = {}) {
    const flow = getFlow(chapterId);
    if (flow.promise) {
      const queued = flow.rerun;
      flow.rerun = {
        paragraphs,
        visiblePageIds,
        includeTrailing: includeTrailing || Boolean(queued && queued.includeTrailing),
        holdLastPage: Boolean(holdLastPage) && (queued ? queued.holdLastPage : true),
      };
      return flow.promise;
    }
    flow.promise = (async () => {
      const summary = { runs: 0, error: null };
      let job = { paragraphs, includeTrailing, holdLastPage: Boolean(holdLastPage), visiblePageIds };
      try {
        while (job) {
          flow.rerun = null;
          summary.runs += 1;
          const r = await runOnce(chapterId, job.paragraphs, job.includeTrailing, flow, {
            holdLastPage: job.holdLastPage,
            visiblePageIds: job.visiblePageIds,
          });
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
        flow.sectionInflight = new Set();
        flow.queued = new Set();
        onChange(chapterId);
      }
      return summary;
    })();
    return flow.promise;
  }

  // 生成本章要点清单（只有手动的"生成本章清单"按钮会调用）。先把还没分析的段落（含最后一段）分析完，再发清单请求。
  // 清单这一轮不追加进 session.messages。返回 { ok, error }。
  //   covered：生成时这一章读者看过的要点文字（由侧边栏传入），之后记下的要点以它为界。
  async function generateChecklist(chapterId, paragraphs, { covered = [] } = {}) {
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
    traceRequestStart(session, 'checklist');
    let call;
    try {
      call = await callModel(messages);
    } catch (err) {
      pushLog(session, { kind: 'checklist', ms: 0, paragraphs: 0, chars: 0, usage: usageOf(null), ok: false, error: errorText(err) });
      await persist(session);
      onChange(chapterId);
      return { ok: false, error: errorText(err) };
    }
    if (isStale(session)) {
      traceDiscarded(session, 'checklist', call);
      return { ok: false, error: '本章缓存已被清除' };
    }
    countUsage(session, call);

    const logBase = { kind: 'checklist', ms: call.ms, paragraphs: 0, chars: 0, usage: call.usage };
    let error = null;
    if (call.resp.finishReason === 'length') error = '输出被截断（finish_reason=length）';
    else if (!call.parsed.ok) error = call.parsed.error === 'empty' ? '返回内容为空' : '返回内容不是合法的 json';
    let checked = null;
    if (!error) {
      checked = validateChecklist(call.parsed.value, knownIds, exerciseIdsOf(session.results));
      if (!checked.overview && checked.checklist.length === 0) error = '返回里没有有效的要点清单';
    }
    if (error) {
      pushLog(session, { ...logBase, ok: false, error });
      await persist(session);
      onChange(chapterId);
      return { ok: false, error };
    }
    session.checklist = {
      overview: checked.overview,
      checklist: checked.checklist,
      covered: cleanTexts(covered),
      at: now(),
    };
    pushLog(session, { ...logBase, ok: true, error: null });
    await persist(session);
    onChange(chapterId);
    return { ok: true, error: null };
  }

  // 删除这一章的 session 和 result，以及术语缓存里这一章解释过的术语（这样重新分析时可以再解释一次）。
  // 正在跑的流程发现会话已被清掉后会自己停下，不再写回。
  async function clearChapter(chapterId) {
    sessions.delete(chapterId);
    await storage.remove(sessionKey(bookKey, chapterId));
    await storage.remove(resultKey(bookKey, chapterId));
    await loadTerms();
    const kept = termsCache.items.filter((t) => t.chapterId !== chapterId);
    if (kept.length !== termsCache.items.length) {
      termsCache.items = kept;
      await persistTerms();
    }
    onChange(chapterId);
  }

  return {
    bookKey,
    bookTitle,
    analyzePending,
    generateChecklist,
    clearChapter,
    terms: () => (termsCache ? termsCache.items : []), // 同步，整本书已解释的术语；还没读进内存时是空数组
    loadTerms, // 异步，把术语缓存读进内存
    getSession: loadSession, // 异步，会从存储加载
    peek: (chapterId) => sessions.get(chapterId) || null, // 同步，只看内存缓存
    isRunning: (chapterId) => Boolean(flows.get(chapterId) && flows.get(chapterId).promise),
    getInflight: (chapterId) => (flows.get(chapterId) ? flows.get(chapterId).inflight : new Set()),
    getInflightSections: (chapterId) => (flows.get(chapterId) ? flows.get(chapterId).sectionInflight : new Set()), // 正在请求选重点的小节 id
    getQueued: (chapterId) => (flows.get(chapterId) ? flows.get(chapterId).queued : new Set()), // 这一轮排上的全部段落 id（含还没发出的批次），没有在跑的轮时为空
  };
}

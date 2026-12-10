// 解析和校验模型返回的 json。纯函数。

import { LABEL_IDS, LIMITS, MARK_TYPE_IDS } from './config.js';

// 整段是一个代码块：以三个反引号开头（后面可以跟语言名），以三个反引号结尾。捕获中间的内容。
const FENCED_BLOCK = /^```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\s*```$/;

// 先 trim 再解析。内容为空（包括全是空格，这是 DeepSeek JSON 模式失败时的常见表现）
// 返回 empty，解析失败返回 invalid_json。
// 不支持 JSON 输出模式的模型（比如 glm-5.2、glm-4.7-flash）可能把 json 包在代码块里，或者前后带一句说明，
// 直接解析失败时依次再试：整段是代码块时取块里的内容；取第一个 { 到最后一个 } 之间的内容。
// DeepSeek 的 JSON 模式返回的是纯 json，第一步就解析成功，行为不变。
export function parseModelJson(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) return { ok: false, error: 'empty' };
  const candidates = [text];
  const fenced = FENCED_BLOCK.exec(text);
  if (fenced) candidates.push(fenced[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // 换下一种取法
    }
  }
  return { ok: false, error: 'invalid_json' };
}

// 按字符（而不是 UTF-16 单元）截断，避免把代理对截成两半。
function truncate(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

function toText(value, max = Infinity) {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  return truncate(text.trim(), max);
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true') return true;
    if (v === 'false') return false;
  }
  return undefined;
}

// 正整数：接受数字和数字字符串，其他一律不要。
// 只转换 number 和 string 两种类型：Number(true) 是 1，Number(null) 是 0，不能直接套 Number()。
function toPositiveInt(v) {
  let n = NaN;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

// 校验一个编号数组：接受数字和数字字符串，只保留 1 到 count 之间的整数，去重，升序。
// 不是数组、count 不是正整数时返回空数组。
function toNumbers(value, count) {
  if (!Array.isArray(value) || !Number.isInteger(count) || count < 1) return [];
  const seen = new Set();
  for (const v of value) {
    const n = toPositiveInt(v);
    if (n !== null && n <= count) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

// 校验 key，得到划线句的标注 [{ n, type, level }]，按 n 升序。
//   key 是对象：按 claim、method、fact 的顺序处理三个编号数组（规则同 toNumbers），
//     同一个编号出现在多类时，保留先处理到的那一类。对象里其他名字的键一律忽略。
//     level 是重要度：编号在 minor 数组里为 1，否则为 2。minor 里出现、但不在任何类型数组里的编号直接忽略
//     （它不是划线句）；minor 缺失或不是数组时当空数组。
//     3 级的重点句不在这里给出：它按小节选，由 validateSectionTop 校验。v5 的提示词曾让模型在 key 里给 top，
//     模型就算还给了 top，这里也一律忽略，level 只有 1 和 2。
//   key 是数组：模型偶尔会沿用旧格式，全部当 claim，level 为 2。
//   其他情况返回空数组。
function toMarks(value, count) {
  if (Array.isArray(value)) return toNumbers(value, count).map((n) => ({ n, type: 'claim', level: 2 }));
  if (!value || typeof value !== 'object') return [];
  const minor = new Set(toNumbers(value.minor, count));
  const seen = new Set();
  const marks = [];
  for (const type of MARK_TYPE_IDS) {
    for (const n of toNumbers(value[type], count)) {
      if (seen.has(n)) continue;
      seen.add(n);
      marks.push({ n, type, level: minor.has(n) ? 1 : 2 });
    }
  }
  return marks.sort((a, b) => a.n - b.n);
}

// 校验小节重点 sectionTop，返回 [{ section, id, n }]。
//   value：模型给的 sectionTop 原值，应当是 [{ id, n }] 的数组。
//   sections：这次请求里列出的小节 [{ id, ids }]，id 是小节 id，ids 是小节里的正文段落 id。
//   每一项必须同时满足：id 属于列出的某个小节的段落；n 是正整数（接受数字字符串，规则同 toNumbers）。
//     n 是否在这一段的句子编号范围内，由写结果时对照段落的单元来判断，这里不知道单元数。
//   重复的 (id, n) 去重；同一节最多保留 LIMITS.sectionTops 条，多出的按出现顺序丢弃（重复的不占名额）。
//   结构不对（value 不是数组、元素不是对象）时丢弃那一项或返回空数组，不抛异常。
//   section 是这一句所属小节的 id。同一个段落 id 出现在多个小节里时（不应该发生），归到先列出的那一节。
export function validateSectionTop(value, sections) {
  if (!Array.isArray(value)) return [];
  const owner = new Map();
  for (const s of Array.isArray(sections) ? sections : []) {
    if (!s || !Array.isArray(s.ids)) continue;
    for (const id of s.ids) if (typeof id === 'string' && !owner.has(id)) owner.set(id, s.id);
  }
  const out = [];
  const seen = new Set();
  const perSection = new Map();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!owner.has(id)) continue;
    const n = toPositiveInt(item.n);
    if (n === null) continue;
    const key = `${id}\n${n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const section = owner.get(id);
    const count = perSection.get(section) || 0;
    if (count >= LIMITS.sectionTops) continue;
    perSection.set(section, count + 1);
    out.push({ section, id, n });
  }
  return out;
}

// 校验要点的段落 id 数组：只保留字符串，且在 allowed 集合里的，去重，保持原来的先后。
function toIds(value, allowed) {
  const ids = [];
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === 'string' && allowed.has(id) && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

// 一条要点的文字：只接受字符串，先 trim 再截断。
function pointText(value, max) {
  return typeof value === 'string' ? truncate(value.trim(), max) : '';
}

// 把数组或 Set 形式的段落 id 收成 Set，只留字符串。不是数组也不是 Set 时是空集合。
function toIdSet(value) {
  const set = new Set();
  if (Array.isArray(value) || value instanceof Set) {
    for (const id of value) if (typeof id === 'string') set.add(id);
  }
  return set;
}

// 去掉练习题段落的 id。输入的 ids 已经是校验过的、不为空的数组。
// 返回去掉之后剩下的 ids；为空说明这条只出自练习题，调用方要整条丢弃。
function withoutExercises(ids, exerciseIds) {
  return exerciseIds.size ? ids.filter((id) => !exerciseIds.has(id)) : ids;
}

// 校验一批段落的返回。
//   expectedIds：本批发送的段落 id。
//   unitCounts：{ 段落id: 该段的单元数 }，用来限定 key 里编号的范围；缺省或没有这个 id 时 marks 为空数组。
//   knownIds：这一章前面批次已经有结果的段落 id，可以不传。模型常会引用前面批次的段落，要点的 ids 里这些也保留。
//   sections：这一批的请求里列出的小节 [{ id, ids }]，可以不传（没列出小节时）。sectionTop 按它校验。
//   priorExerciseIds：前面批次里 label 为 exercise 的段落 id（数组或 Set），可以不传。要点排除练习题时用，
//     函数内部再并上本批结果里 label 为 exercise 的 id。
// 返回 { results: { id: { label, skippable, summary, reason, marks } }, missing, extra, keyPoints, terms, sectionTop }
//   missing：expectedIds 里没有得到有效结果的 id（缺失、label 非法都算）。
//   extra：返回里出现、但不在 expectedIds 里的 id（已丢弃）。
//   marks：[{ n, type, level }]，n 是句子编号，type 是 claim、method、fact 之一，level 是重要度 1 或 2，
//     按 n 升序，解析规则见 toMarks。3 级的重点句不在 marks 里给出，见 sectionTop。
//   key 缺失或不合法不算这一段缺失，marks 给空数组；skippable 为 true 的段落 marks 一律为空数组。
//   skippable 缺失或不是布尔值（也不是 "true"、"false" 字符串）时一律按 false：误标可跳过的代价（读者会直接跳过）
//     比漏标大，和提示词里"拿不准填 false"一致，不再按 label 补默认值。
//   label 为 heading（插件没认出来的小标题）或 exercise（练习题）时：skippable 强制为 false，reason 为空字符串，
//     marks 为空数组，summary 照常校验。
//   keyPoints：[{ point, ids }]。point 为空的丢弃，超过 LIMITS.keyPoint 的截断；
//     ids 只保留本批 expectedIds 或 knownIds 里的，去重。练习题的题目、答案、评分说明不是书里的要点：
//       过滤后不为空时，去掉其中练习题段落的 id，去掉后为空的整条丢弃（它只出自练习题）；
//       过滤后为空（包括旧格式的字符串）时，ids 设为本批第一个有有效结果、而且不是小标题也不是练习题的段落的 id，
//       否则这条要点在任何范围里都匹配不上，等于丢了；本批有段落但没有这样的段落（全是练习题、小标题或校验失败）时，整条丢弃。
//       不挂到小标题上：一批是 [小标题"练习"，练习题……] 时，没有出处的要点多半出自练习题；
//       也不挂到校验失败的段落上：它没有结果，重试时可能被标成练习题，已经合并的要点不会回头清理。
//       没有本批段落（expectedIds 为空）时没有兜底的 id，ids 为空，这条仍然保留。
//   sectionTop：[{ section, id, n }]，见 validateSectionTop。缺失或结构不对时是空数组。
export function validateBatch(value, expectedIds, unitCounts = {}, knownIds = [], sections = [], priorExerciseIds = []) {
  const counts = unitCounts && typeof unitCounts === 'object' ? unitCounts : {};
  const expected = Array.from(expectedIds || []);
  const expectedSet = new Set(expected);
  const results = {};
  const extra = [];

  const items = value && Array.isArray(value.paragraphs) ? value.paragraphs : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = toText(item.id);
    if (!id) continue;
    if (!expectedSet.has(id)) {
      if (!extra.includes(id)) extra.push(id);
      continue;
    }
    if (Object.hasOwn(results, id)) continue; // 重复的 id，保留第一个有效的
    if (!LABEL_IDS.includes(item.label)) continue; // label 非法，这一项算缺失

    // skippable 缺失或不是布尔值时按 false，不按 label 补默认值
    let skippable = toBool(item.skippable) === true;
    if (item.label === 'core') skippable = false; // 核心论点一律不可跳过
    // 小标题和练习题不是论述正文：不可跳过（正文上不变淡），没有跳过理由，也不划线。
    // 模型给的 skippable、reason、key 一律不要。
    const nonProse = item.label === 'heading' || item.label === 'exercise';
    if (nonProse) skippable = false;

    results[id] = {
      label: item.label,
      skippable,
      summary: toText(item.summary, LIMITS.summary),
      reason: nonProse ? '' : toText(item.reason, LIMITS.reason),
      marks: nonProse || skippable || !Object.hasOwn(counts, id) ? [] : toMarks(item.key, counts[id]),
    };
  }

  const missing = expected.filter((id) => !Object.hasOwn(results, id));

  const keyPoints = [];
  if (value && Array.isArray(value.keyPoints)) {
    const allowed = new Set([...expected, ...Array.from(knownIds || [])]);
    // 练习题段落：前面批次的，加上本批结果里 label 为 exercise 的
    const exerciseIds = toIdSet(priorExerciseIds);
    for (const [id, r] of Object.entries(results)) if (r.label === 'exercise') exerciseIds.add(id);
    // 兜底的段落：本批第一个有有效结果、不是小标题也不是练习题的段落。本批有段落但没有这样的段落时，要点丢弃
    const fallbackId = expected.find(
      (id) => Object.hasOwn(results, id) && results[id].label !== 'heading' && !exerciseIds.has(id),
    );
    const hasBatch = expected.length > 0;
    for (const k of value.keyPoints) {
      const isObject = k && typeof k === 'object' && !Array.isArray(k);
      const point = pointText(isObject ? k.point : k, LIMITS.keyPoint);
      if (!point) continue;
      const given = isObject ? toIds(k.ids, allowed) : [];
      if (given.length) {
        const ids = withoutExercises(given, exerciseIds);
        if (ids.length === 0) continue; // 只出自练习题
        keyPoints.push({ point, ids });
      } else if (!hasBatch) {
        keyPoints.push({ point, ids: [] });
      } else if (fallbackId !== undefined) {
        keyPoints.push({ point, ids: [fallbackId] });
      }
    }
  }

  const terms = [];
  if (value && Array.isArray(value.terms)) {
    for (const t of value.terms) {
      if (!t || typeof t !== 'object') continue;
      const term = toText(t.term);
      const explain = toText(t.explain);
      if (term && explain) terms.push({ term, explain });
    }
  }

  const sectionTop = validateSectionTop(value && value.sectionTop, sections);

  return { results, missing, extra, keyPoints, terms, sectionTop };
}

// 校验要点清单。knownIds：本章已有结果的段落 id，paragraphIds 里只保留这些。
// exerciseIds：本章 label 为 exercise 的段落 id（数组或 Set），可以不传。练习题不是书里的要点：
// paragraphIds 先按 knownIds 过滤，过滤后不为空时再去掉练习题段落的 id，去掉后为空的整条丢弃（它只出自练习题）；
// 模型本来就没给出有效 id 的条目照旧保留，paragraphIds 为空数组。
// 最多保留 LIMITS.checklistPoints 条，丢弃的无效项不占名额（写法同 validateMerge）。
// 返回 { overview, checklist: [{ point, paragraphIds }] }
export function validateChecklist(value, knownIds, exerciseIds = []) {
  const known = new Set(Array.from(knownIds || []));
  const exercises = toIdSet(exerciseIds);
  const overview = toText(value && value.overview);
  const checklist = [];
  if (value && Array.isArray(value.checklist)) {
    for (const item of value.checklist) {
      if (checklist.length >= LIMITS.checklistPoints) break;
      if (!item || typeof item !== 'object') continue;
      const point = toText(item.point);
      if (!point) continue;
      let ids = [];
      if (Array.isArray(item.paragraphIds)) {
        for (const id of item.paragraphIds) {
          if (typeof id === 'string' && known.has(id) && !ids.includes(id)) ids.push(id);
        }
      }
      if (ids.length) {
        ids = withoutExercises(ids, exercises);
        if (ids.length === 0) continue; // 只出自练习题
      }
      checklist.push({ point, paragraphIds: ids });
    }
  }
  return { overview, checklist };
}

// 校验中途整理的返回 { points: [{ point, ids }] }，返回 [{ point, ids }]。
// point 为空的丢弃，超过 LIMITS.keyPoint 的截断；ids 只保留 knownIds（输入里出现过的段落 id）里的，去重。
// 没有任何 id 可保留时 ids 为空数组，这条仍然保留：整理结果在"本章"页里整条显示，不需要靠 ids 匹配。
// 模型多给了的话只留前 LIMITS.mergePoints 条，保证"本章"页一眼看到的条数有上限。
export function validateMerge(value, knownIds) {
  const known = new Set(Array.from(knownIds || []));
  const points = [];
  if (value && Array.isArray(value.points)) {
    for (const item of value.points) {
      if (points.length >= LIMITS.mergePoints) break;
      if (!item || typeof item !== 'object') continue;
      const point = pointText(item.point, LIMITS.keyPoint);
      if (!point) continue;
      points.push({ point, ids: toIds(item.ids, known) });
    }
  }
  return points;
}

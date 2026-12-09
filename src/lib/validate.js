// 解析和校验模型返回的 json。纯函数。

import { LABEL_IDS, LIMITS, MARK_TYPE_IDS } from './config.js';

// 先 trim 再解析。内容为空（包括全是空格，这是 DeepSeek JSON 模式失败时的常见表现）
// 返回 empty，解析失败返回 invalid_json。
export function parseModelJson(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) return { ok: false, error: 'empty' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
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

// 校验一个编号数组：接受数字和数字字符串，只保留 1 到 count 之间的整数，去重，升序。
// 不是数组、count 不是正整数时返回空数组。
// 只转换 number 和 string 两种类型：Number(true) 是 1，Number(null) 是 0，不能直接套 Number()。
function toNumbers(value, count) {
  if (!Array.isArray(value) || !Number.isInteger(count) || count < 1) return [];
  const seen = new Set();
  for (const v of value) {
    let n = NaN;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= count) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

// 校验 key，得到划线句的类型标注 [{ n, type }]，按 n 升序。
//   key 是对象：按 claim、method、fact 的顺序处理三个编号数组（规则同 toNumbers），
//     同一个编号出现在多类时，保留先处理到的那一类。对象里其他名字的键一律忽略。
//   key 是数组：模型偶尔会沿用旧格式，全部当 claim。
//   其他情况返回空数组。
function toMarks(value, count) {
  if (Array.isArray(value)) return toNumbers(value, count).map((n) => ({ n, type: 'claim' }));
  if (!value || typeof value !== 'object') return [];
  const seen = new Set();
  const marks = [];
  for (const type of MARK_TYPE_IDS) {
    for (const n of toNumbers(value[type], count)) {
      if (seen.has(n)) continue;
      seen.add(n);
      marks.push({ n, type });
    }
  }
  return marks.sort((a, b) => a.n - b.n);
}

// 校验一批段落的返回。
//   expectedIds：本批发送的段落 id。
//   unitCounts：{ 段落id: 该段的单元数 }，用来限定 key 里编号的范围；缺省或没有这个 id 时 marks 为空数组。
// 返回 { results: { id: { label, skippable, summary, reason, marks } }, missing, extra, keyPoints, terms }
//   missing：expectedIds 里没有得到有效结果的 id（缺失、label 非法都算）。
//   extra：返回里出现、但不在 expectedIds 里的 id（已丢弃）。
//   marks：[{ n, type }]，n 是句子编号，type 是 claim、method、fact 之一，按 n 升序，解析规则见 toMarks。
//   key 缺失或不合法不算这一段缺失，marks 给空数组；skippable 为 true 的段落 marks 一律为空数组。
export function validateBatch(value, expectedIds, unitCounts = {}) {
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

    let skippable = toBool(item.skippable);
    if (skippable === undefined) skippable = item.label === 'filler' || item.label === 'repeat';
    if (item.label === 'core') skippable = false; // 核心论点一律不可跳过

    results[id] = {
      label: item.label,
      skippable,
      summary: toText(item.summary, LIMITS.summary),
      reason: toText(item.reason, LIMITS.reason),
      marks: skippable || !Object.hasOwn(counts, id) ? [] : toMarks(item.key, counts[id]),
    };
  }

  const missing = expected.filter((id) => !Object.hasOwn(results, id));

  const keyPoints = [];
  if (value && Array.isArray(value.keyPoints)) {
    for (const k of value.keyPoints) {
      const text = typeof k === 'string' ? k.trim() : '';
      if (text) keyPoints.push(text);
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

  return { results, missing, extra, keyPoints, terms };
}

// 校验要点清单。knownIds：本章已有结果的段落 id，paragraphIds 里只保留这些。
// 返回 { overview, checklist: [{ point, paragraphIds }] }
export function validateChecklist(value, knownIds) {
  const known = new Set(Array.from(knownIds || []));
  const overview = toText(value && value.overview);
  const checklist = [];
  if (value && Array.isArray(value.checklist)) {
    for (const item of value.checklist) {
      if (!item || typeof item !== 'object') continue;
      const point = toText(item.point);
      if (!point) continue;
      const ids = [];
      if (Array.isArray(item.paragraphIds)) {
        for (const id of item.paragraphIds) {
          if (typeof id === 'string' && known.has(id) && !ids.includes(id)) ids.push(id);
        }
      }
      checklist.push({ point, paragraphIds: ids });
    }
  }
  return { overview, checklist };
}

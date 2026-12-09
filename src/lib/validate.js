// 解析和校验模型返回的 json。纯函数。

import { LABEL_IDS, LIMITS } from './config.js';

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

// 校验一批段落的返回。
//   expectedIds：本批发送的段落 id。
// 返回 { results: { id: { label, skippable, summary, reason } }, missing, extra, keyPoints, terms }
//   missing：expectedIds 里没有得到有效结果的 id（缺失、label 非法都算）。
//   extra：返回里出现、但不在 expectedIds 里的 id（已丢弃）。
export function validateBatch(value, expectedIds) {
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

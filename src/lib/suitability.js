// 判断一本书适不适合逐段分析：提示词、要发给模型的内容、对模型返回的校验，以及按书记录的自动分析规则。
// 纯函数，不碰 chrome 和 DOM，侧边栏负责读写存储和发请求。
//
// 逐段分析（给每段标出作用、可跳过的段落和要点句）对观点、方法、知识类的书有用；
// 小说、漫画这类价值在阅读过程本身的书，或者词典、菜谱这类拿来查的书，不需要。
// 所以第一次打开一本书时判断一次，结果按书存下来，以后不再判断。拿不准时按适合处理，效果不会比以前差。

import { BOOK_INFO_LIMITS } from './config.js';

// 判断请求的 system 提示词，固定不变，不拼任何变量。
// 要求输出 json：通义千问等服务商的 JSON 模式要求提示词里出现小写的 json 这个词。
export const SUITABILITY_PROMPT = [
  '你帮读者判断一本电子书适不适合用"逐段分析"辅助阅读。逐段分析会给每段标出作用（核心论点、论据、案例、过渡、重复），标出可以跳过的段落，并划出观点、方法、事实这类要点句，帮读者抓住要点、跳过水分。',
  '适合：价值主要在观点、知识和方法的书，比如商业管理、投资理财、心理、自我提升、方法论、科普、社科、思想、教材和专业书、以论证为主的历史书。',
  '不适合：价值在阅读过程本身，或者不是从头读到尾的书，比如小说、散文、诗歌、剧本；漫画、绘本、图册、摄影集这类以图片为主的书；词典、菜谱、手册、题库这类拿来查的工具书；以讲故事为主的传记、回忆录。',
  '拿不准时判断为适合。',
  '用户会给出书名、作者、得到的分类、简介、已加载页面的统计和一段正文，有的项可能没有。得到的分类比较粗，只作参考；正文字数很少、图片很多，说明这本书以图片为主。',
  '只输出 json：{"suitable":true,"kind":"书的类型，不超过 8 个字，如投资、小说、漫画","reason":"一句理由，不超过 30 个字"}',
].join('\n');

// 校验结果里 kind 和 reason 的字符数上限。提示词要求 8 个字和 30 个字，这里是宽松的上限。
const KIND_MAX = 12;
const REASON_MAX = 60;

// 按字符（而不是 UTF-16 单元）截断，避免把代理对截成两半。
function truncate(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

// 字符串字段：不是字符串的当空串，去掉首尾空白，最多取 max 个字符。
function toText(value, max) {
  return typeof value === 'string' ? truncate(value.trim(), max).trim() : '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteOrZero(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// 整理内容脚本转来的书籍信息 { title, author, category, intro }。内容来自页面，侧边栏要再校验一遍：
// 只留这四个字段，不是字符串的当空串，去掉首尾空白，按 BOOK_INFO_LIMITS 截断；
// 不是普通对象、或四项都是空串时返回 null（没有信息）。
export function normalizeBookInfo(raw) {
  if (!isPlainObject(raw)) return null;
  const info = {};
  for (const name of Object.keys(BOOK_INFO_LIMITS)) info[name] = toText(raw[name], BOOK_INFO_LIMITS[name]);
  return info.title || info.author || info.category || info.intro ? info : null;
}

// 去掉书名后面的站点后缀。阅读页的 document.title 形如"以交易为生II：卖出的艺术（珍藏版） - 得到APP"。
// 只认结尾处"分隔符 + 得到（+ APP、电子书这类常见的字样）"，书名中间或别的写法里的"得到"不动。
const TITLE_SUFFIX = /\s*[-–—|｜]\s*得到\s*(?:APP|App|app|电子书|阅读器|网页版|网页端)?\s*$/;

export function cleanTitle(title) {
  if (typeof title !== 'string') return '';
  return title.replace(TITLE_SUFFIX, '').trim();
}

// 从已加载的章里取一段正文，并统计页面。
// chapters：[{ paragraphs, pages }]，paragraphs 是 segmentChapter 的段落，pages 是它的 diagnostics.pages（每项有 chars、images）。
// 返回 { text, pages, chars, images }：pages、chars、images 是所有章的页数、字数、图片数合计，
// 用来认出以图片为主的书；text 取正文最多的那一章（按它的正文段落总字数比，一样多取前面的章），
// 从头起按顺序拼 kind 为 text 或 heading 的段落文字，换行分隔，总长不超过 maxChars，最后一段放不下就截断。
// 输入不合法时返回空串和 0。
export function pickSample(chapters, maxChars = 600) {
  const out = { text: '', pages: 0, chars: 0, images: 0 };
  if (!Array.isArray(chapters)) return out;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;

  let best = null;
  let bestChars = 0;
  for (const chapter of chapters) {
    if (!isPlainObject(chapter)) continue;
    for (const page of Array.isArray(chapter.pages) ? chapter.pages : []) {
      if (!isPlainObject(page)) continue;
      out.pages += 1;
      out.chars += finiteOrZero(page.chars);
      out.images += finiteOrZero(page.images);
    }
    const texts = [];
    let chars = 0;
    for (const p of Array.isArray(chapter.paragraphs) ? chapter.paragraphs : []) {
      if (!isPlainObject(p) || (p.kind !== 'text' && p.kind !== 'heading') || typeof p.text !== 'string') continue;
      const text = p.text.trim();
      if (!text) continue;
      texts.push(text);
      chars += Array.from(text).length;
    }
    if (chars > bestChars) {
      best = texts;
      bestChars = chars;
    }
  }

  if (best && limit > 0) {
    const parts = [];
    let used = 0;
    for (const text of best) {
      const room = limit - used - (parts.length ? 1 : 0); // 段与段之间的换行也占一个字符
      if (room <= 0) break;
      const part = truncate(text, room);
      parts.push(part);
      used += (parts.length > 1 ? 1 : 0) + Array.from(part).length;
    }
    out.text = parts.join('\n');
  }
  return out;
}

// 单行文字：连续的空白（含换行）合成一个空格，去掉首尾空白。
function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

// 判断请求的 user 消息，每项一行，空的项整行不写：
//   书名、作者、得到的分类、简介、已加载页面的统计，最后是正文节选（单独占后面几行）。
// 简介里的 ** 是阅读器简介里带的加粗标记，去掉。
// sample 是 pickSample 的返回值；没有、或页数为 0 时不写"已加载"，text 为空时不写"正文节选"。
export function buildSuitabilityMessage({ title, author, category, intro, sample } = {}) {
  const lines = [];
  const add = (label, value) => {
    if (value) lines.push(`${label}：${value}`);
  };
  add('书名', oneLine(title));
  add('作者', oneLine(author));
  add('得到的分类', oneLine(category));
  add('简介', oneLine(typeof intro === 'string' ? intro.replace(/\*\*/g, '') : ''));
  if (isPlainObject(sample)) {
    if (finiteOrZero(sample.pages) > 0) {
      lines.push(`已加载：${finiteOrZero(sample.pages)} 页，共 ${finiteOrZero(sample.chars)} 字，图片 ${finiteOrZero(sample.images)} 张`);
    }
    if (typeof sample.text === 'string' && sample.text.trim()) lines.push('正文节选：', sample.text.trim());
  }
  return lines.join('\n');
}

// 校验模型的判断结果。value 是 parseModelJson 解析出的值。
// 必须是普通对象，suitable 必须是布尔值，否则返回 null（调用方当作判断失败，按适合处理）。
// kind、reason 不是字符串时当空串，去掉首尾空白，超出上限的截断。
export function validateSuitability(value) {
  if (!isPlainObject(value) || typeof value.suitable !== 'boolean') return null;
  return { suitable: value.suitable, kind: toText(value.kind, KIND_MAX), reason: toText(value.reason, REASON_MAX) };
}

// 把存储里读出来的按书记录整理成 { auto, judge, retry }。
//   auto：用户在这本书上手动设的自动分析开关，只能是 true、false 或 null（没设过）。
//   judge：判断结果 { suitable, kind, reason, at, source }，或 null（还没判断过）。
//     source 只认 'model'（模型判断）和 'existing'（这本书以前分析过，没有发请求），别的当 'model'；
//     at 是判断的时间戳，不是有限数时为 0。suitable 不是布尔值时整个 judge 当没有。
//   retry：上一次判断请求失败了（接口出错或返回不合法），还没有判断结果。只认 true，有 judge 时总是 false。
//     判断失败期间这本书按适合处理、会被分析，存储里因此有了它的 session；下次打开时如果走"以前分析过"的捷径，
//     一次网络错误就会让一本小说永远被当成适合。所以 retry 为 true 时不走捷径，一定问模型。
// raw 不是对象（没有记录、存坏了）时返回 { auto: null, judge: null, retry: false }。
export function normalizeBookRecord(raw) {
  const empty = { auto: null, judge: null, retry: false };
  if (!isPlainObject(raw)) return empty;
  const auto = typeof raw.auto === 'boolean' ? raw.auto : null;
  const j = raw.judge;
  if (!isPlainObject(j) || typeof j.suitable !== 'boolean') return { auto, judge: null, retry: raw.retry === true };
  return {
    auto,
    retry: false,
    judge: {
      suitable: j.suitable,
      kind: toText(j.kind, KIND_MAX),
      reason: toText(j.reason, REASON_MAX),
      at: Number.isFinite(j.at) ? j.at : 0,
      source: j.source === 'existing' ? 'existing' : 'model',
    },
  };
}

// 这本书现在要不要自动分析：true、false，或 null（还没判断，要先判断）。
// record 是 normalizeBookRecord 的结果，globalAuto 是设置里的 autoAnalyze（现在只作为旧设置的默认值）。
// 优先级从高到低：
//   1. 用户在这本书上手动设过（record.auto 是布尔值）：用它。
//   2. 设置里全局关掉了自动分析（旧设置）：不分析，也不发判断请求。
//   3. 已经判断过：按判断结果。
//   4. 还没判断：null。
export function bookAuto(record, globalAuto) {
  if (record && typeof record.auto === 'boolean') return record.auto;
  if (globalAuto !== true) return false;
  if (record && record.judge && typeof record.judge.suitable === 'boolean') return record.judge.suitable;
  return null;
}

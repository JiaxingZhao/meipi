// 模型服务商：地址和默认模型、请求体里的思考和 JSON 参数、价格、用量字段的统一。纯函数。
// 目前接了两个，都是 OpenAI 兼容接口（POST <baseUrl>/chat/completions）：DeepSeek 和智谱 GLM。
// 选 DeepSeek 时请求体和 v0.16 之前逐字相同；服务商相关的差别都收在这个文件里，chatJson 只管拼请求。

import { DEFAULT_BASE_URL, DEFAULT_MODEL, MODEL_OPTIONS } from './config.js';

// 价格单位：每百万 token，currency 是货币符号。miss 是输入未命中缓存，hit 是输入命中缓存，out 是输出。
// DeepSeek 用非高峰价（高峰时段翻倍，只做粗略估算），原来所有模型共用这一个价格，所以放在 defaultPrice 里；
// 智谱 GLM 按模型列价格，表里没有的模型不估算费用。
export const PROVIDERS = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    models: MODEL_OPTIONS,
    currency: '$',
    keyPlaceholder: 'sk-…',
    prices: {},
    defaultPrice: { miss: 0.15, hit: 0.003, out: 0.6 },
  },
  glm: {
    id: 'glm',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-5.3-flash',
    models: ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-4.7-flash', 'glm-5.2', 'glm-5.3', 'glm-5.4'],
    currency: '¥',
    keyPlaceholder: '智谱开放平台的 API key',
    prices: {
      'glm-5.3-flash': { miss: 0.8, hit: 0.23, out: 2.8 },
      'glm-5.3-flashx': { miss: 2, hit: 0.57, out: 7 },
      'glm-4.7-flash': { miss: 0, hit: 0, out: 0 },
      'glm-5.2': { miss: 8, hit: 2, out: 28 },
      'glm-5.3': { miss: 8, hit: 2, out: 28 },
      'glm-5.4': { miss: 8, hit: 2, out: 28 },
    },
    defaultPrice: null,
  },
};
export const PROVIDER_IDS = Object.keys(PROVIDERS);

// 不认识的服务商 id（包括没有、手动改坏的存储值）一律按 deepseek 处理。
export function resolveProvider(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id) ? id : 'deepseek';
}

// 从 glm 模型名里解析版本，比如 glm-5.3-flash 得到 { major: 5, minor: 3 }，glm-5 的 minor 当 0。
// 模型名先 trim、转小写；解析不出来返回 null。
function glmVersion(model) {
  const m = /^glm-(\d+)(?:\.(\d+))?/.exec(String(model ?? '').trim().toLowerCase());
  return m ? { major: Number(m[1]), minor: m[2] === undefined ? 0 : Number(m[2]) } : null;
}

// 版本是否 >= major.minor
function atLeast(v, major, minor) {
  return v.major > major || (v.major === major && v.minor >= minor);
}

// 一次请求里随服务商和模型变化的部分：
//   body：并进请求体的字段（思考、JSON 输出）
//   extraMaxTokens：加在 max_tokens 上的余量。思考的 token 算在 max_tokens 里（文档没写，按包含处理），要留足
//   maxTemperature：temperature 的上限，请求时超过会被截到这个值
//   timeoutMs：没有指定超时时用的默认值，思考模型每次请求更慢
// 每次返回新对象，调用方可以放心修改。
export function requestOptions(providerId, model) {
  if (resolveProvider(providerId) === 'deepseek') {
    // 思考模式默认是开着的，必须显式关掉，temperature 才会生效
    return {
      body: { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } },
      extraMaxTokens: 0,
      maxTemperature: 2,
      timeoutMs: 120000,
    };
  }
  const v = glmVersion(model);
  if (v && atLeast(v, 5, 3)) {
    // glm-5.3 及以上强制思考（传 disabled 会报错），不传 thinking；思考强度设为最低档。支持 JSON 输出。
    return {
      body: { reasoning_effort: 'low', response_format: { type: 'json_object' } },
      extraMaxTokens: 8000,
      maxTemperature: 1,
      timeoutMs: 180000,
    };
  }
  if (v && atLeast(v, 5, 1)) {
    // glm-5.1、glm-5.2 可以关掉思考，但不支持 json_object，靠提示词要求输出 json
    return { body: { thinking: { type: 'disabled' } }, extraMaxTokens: 0, maxTemperature: 1, timeoutMs: 120000 };
  }
  // 其他（glm-4.7、glm-4.7-flash、解析不出版本的）：思考和 JSON 都用模型默认，按会思考留余量
  return { body: {}, extraMaxTokens: 8000, maxTemperature: 1, timeoutMs: 180000 };
}

// 估算费用用的价格：{ miss, hit, out, currency }。表里没有这个模型、也没有默认价格时返回 null。
export function priceOf(providerId, model) {
  const p = PROVIDERS[resolveProvider(providerId)];
  const name = String(model ?? '').trim().toLowerCase();
  const price = Object.hasOwn(p.prices, name) ? p.prices[name] : p.defaultPrice;
  return price ? { ...price, currency: p.currency } : null;
}

// 有限的非负数返回它自己，否则返回 null
function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

// 把各家的 usage 统一成 DeepSeek 的字段，返回新对象，原有字段都保留：
//   prompt_cache_hit_tokens：输入里命中缓存的 token。DeepSeek 直接给；智谱给在 prompt_tokens_details.cached_tokens
//   prompt_cache_miss_tokens：输入里没命中的 token。没给时用 prompt_tokens 减去命中的
//   reasoning_tokens：思考用掉的 token，已经包含在 completion_tokens 里，只是单列出来
// raw 不是对象时返回空对象。
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object' ? raw.prompt_tokens_details : {};
  const hit = count(raw.prompt_cache_hit_tokens) ?? count(details.cached_tokens) ?? 0;
  const miss = count(raw.prompt_cache_miss_tokens) ?? Math.max(0, (count(raw.prompt_tokens) ?? 0) - hit);
  const out = raw.completion_tokens_details && typeof raw.completion_tokens_details === 'object' ? raw.completion_tokens_details : {};
  const reasoning = count(raw.reasoning_tokens) ?? count(out.reasoning_tokens) ?? 0;
  return { ...raw, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, reasoning_tokens: reasoning };
}

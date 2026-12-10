// 模型服务商：地址和默认模型、请求体里的思考和 JSON 参数、价格、用量字段的统一。纯函数。
// 目前接了三个，都是 OpenAI 兼容接口（POST <baseUrl>/chat/completions）：DeepSeek、智谱 GLM 和通义千问（阿里云百炼）。
// 选 DeepSeek 时请求体和 v0.16 之前逐字相同；服务商相关的差别都收在这个文件里，chatJson 只管拼请求。

import { DEFAULT_BASE_URL, DEFAULT_MODEL, MODEL_OPTIONS } from './config.js';

// 价格单位：每百万 token，currency 是货币符号。miss 是输入未命中缓存，hit 是输入命中缓存，out 是输出。
// DeepSeek 用非高峰价（高峰时段翻倍，只做粗略估算），原来所有模型共用这一个价格，所以放在 defaultPrice 里；
// 智谱 GLM 和通义千问按模型列价格，表里没有的模型不估算费用。
// 通义千问的缓存命中价按输入价的 20% 估算（官方的隐式缓存一般按这个比例）；qwen3.8 系列和 qwen4-max 的命中比例
// 官方另列、文档没给具体数，也先按 20% 估。价格是北京地域、输入 128K 以内一档的官方价，只用于粗略估算。
// priceNote 是调试信息里费用估算前面的说明；modelNote 是设置页里模型输入框下面的说明，空串表示不显示。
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
    priceNote: '按非高峰价',
    modelNote: '',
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
    priceNote: '按官方价',
    modelNote:
      'glm-5.3 系列及以上必须开思考（插件设为最低档），每批更慢，思考的 token 按输出计费；' +
      'glm-5.2 可以关掉思考，但不支持 JSON 输出；glm-4.7-flash 免费。',
  },
  qwen: {
    id: 'qwen',
    name: '通义千问（阿里云百炼）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3.8-flash',
    models: ['qwen3.8-flash', 'qwen-flash', 'qwen3.7-plus', 'qwen-plus', 'qwen-max', 'qwen4-max'],
    currency: '¥',
    keyPlaceholder: '百炼的 API key（sk-…）',
    prices: {
      'qwen3.8-flash': { miss: 0.8, hit: 0.16, out: 2.7 },
      'qwen-flash': { miss: 0.15, hit: 0.03, out: 1.5 },
      'qwen3.7-plus': { miss: 2, hit: 0.4, out: 8 },
      'qwen-plus': { miss: 0.8, hit: 0.16, out: 2 },
      'qwen-max': { miss: 2.4, hit: 0.48, out: 9.6 },
      'qwen4-max': { miss: 10, hit: 2, out: 30 },
    },
    defaultPrice: null,
    priceNote: '按官方价（输入 128K 以内一档）',
    modelNote:
      '名字以 qwen 开头的模型，插件会关掉思考；其他模型（百炼上的 glm、deepseek 等）用模型默认的思考设置，可能更慢。' +
      'qwen-flash 最便宜（输入 0.15、输出 1.5 元/百万 token）；qwen3.8-flash 是现在主推的 flash，开通后 90 天内有 100 万 token 免费额度。' +
      'API key 按地域区分，北京的 key 只能调北京的地址；用业务空间地址时，把 baseUrl 换成 https://<业务空间ID>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1。',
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
  const provider = resolveProvider(providerId);
  if (provider === 'deepseek') {
    // 思考模式默认是开着的，必须显式关掉，temperature 才会生效
    return {
      body: { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } },
      extraMaxTokens: 0,
      maxTemperature: 2,
      timeoutMs: 120000,
    };
  }
  if (provider === 'qwen') {
    // temperature 的范围是 [0, 2)，取不到 2，上限设成 1.9
    if (String(model ?? '').trim().toLowerCase().startsWith('qwen')) {
      // 千问的混合模型用请求体顶层的 enable_thinking 开关思考，qwen3.x、qwen4-max 默认开着，必须显式关掉；
      // 关掉思考后支持 json_object（qwen-flash、qwen-plus、qwen-max 也只在非思考模式下支持）
      return {
        body: { enable_thinking: false, response_format: { type: 'json_object' } },
        extraMaxTokens: 0,
        maxTemperature: 1.9,
        timeoutMs: 120000,
      };
    }
    // 百炼上也能调别家的模型（glm、deepseek、kimi 等）。它们的思考开关各不相同，有的只能思考，
    // 传 enable_thinking: false 会请求失败（比如 glm-5.3），所以不传，思考和 JSON 输出都用模型默认，
    // 靠提示词要求输出 json；按会思考留余量。
    return { body: {}, extraMaxTokens: 8000, maxTemperature: 1.9, timeoutMs: 180000 };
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
//   prompt_cache_hit_tokens：输入里命中缓存的 token。DeepSeek 直接给；智谱和百炼给在 prompt_tokens_details.cached_tokens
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

// ---------- 设置里的服务商 ----------
// 设置里 provider 是当前服务商，apiKey、baseUrl、model 是当前服务商的值（调用接口时直接读这三个）；
// profiles 是 { 服务商 id: { apiKey, baseUrl, model } }，记着每个服务商各自的设置，切换服务商时不丢另一个的 key。
// profiles 里当前服务商那一项始终和上面三个值一致，改设置时一起写。
// 下面的函数都返回新对象，不修改传进来的参数：默认设置对象是浅拷贝出来的，profiles 是共用的，原地改会改到默认值。

// 一个服务商的设置，只留三个字符串字段；baseUrl、模型为空时用该服务商的默认值，key 为空就是没填。
function profileOf(providerId, raw) {
  const p = PROVIDERS[resolveProvider(providerId)];
  const r = raw && typeof raw === 'object' ? raw : {};
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  return { apiKey: text(r.apiKey), baseUrl: text(r.baseUrl) || p.baseUrl, model: text(r.model) || p.model };
}

// 只留认识的服务商、结构正确的项。profiles 不是普通对象（数组、null、字符串）时是空对象。
function cleanProfiles(profiles) {
  const out = {};
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return out;
  for (const id of PROVIDER_IDS) {
    if (Object.hasOwn(profiles, id) && profiles[id] && typeof profiles[id] === 'object') out[id] = profileOf(id, profiles[id]);
  }
  return out;
}

// 读出存储里的设置后整理一遍：stored 是存储里的值（可以没有或不是对象），defaults 是默认设置。
// provider 不认识时按 deepseek；profiles 不是对象时当空；当前服务商的 profiles 项由 apiKey、baseUrl、model 生成，
// 所以 v0.16 及以前保存的设置（没有 provider 和 profiles）升级后，原来的 key、地址、模型原样成为 deepseek 的 profile。
// 存储里缺 baseUrl 或模型时用当前服务商的默认值，不会把 GLM 的 key 配上 DeepSeek 的地址。
export function normalizeSettings(stored, defaults) {
  const own = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const provider = resolveProvider(own.provider ?? (defaults && defaults.provider));
  const current = profileOf(provider, own);
  return {
    ...defaults,
    ...own,
    provider,
    ...current,
    profiles: { ...cleanProfiles(own.profiles), [provider]: current },
  };
}

// 在设置页里切换服务商。form 是切换前表单里的 apiKey、baseUrl、model。
// 把它记进 profiles 里旧服务商那一项（只返回新的 profiles，不保存），再取新服务商的设置作为表单的新值；
// 新服务商没有设置过时用它的默认地址和模型、空 key。不点保存直接切回来，看到的是切走前表单里的值。
// 返回 { profiles, form: { apiKey, baseUrl, model } }。
export function switchProvider({ profiles, from, to, form }) {
  const profilesNext = { ...cleanProfiles(profiles), [resolveProvider(from)]: profileOf(from, form) };
  return { profiles: profilesNext, form: profileOf(to, profilesNext[resolveProvider(to)]) };
}

// 设置页点"保存"或"测试连接"时，从表单的原始值得到设置字段：
//   form：{ provider, apiKey, baseUrl, model, temperature, maxBatchChars }，输入框里的值（字符串或数字）
//   profiles：设置页里暂存的各服务商设置（见 switchProvider）
//   defaults：默认设置，temperature、maxBatchChars 不合法时用它的值
// baseUrl、模型留空时用所选服务商的默认值，不用别的服务商的。temperature 不合法（不是数字、小于 0）时用默认值，
// 超过所选服务商的上限时截到上限。返回的 profiles 里所选服务商那一项和表单一致。
export function settingsFromForm(form, profiles, defaults) {
  const provider = resolveProvider(form.provider);
  const current = profileOf(provider, form);
  const temperature = Number(form.temperature);
  const maxBatchChars = Math.round(Number(form.maxBatchChars));
  return {
    provider,
    ...current,
    temperature:
      Number.isFinite(temperature) && temperature >= 0
        ? Math.min(temperature, requestOptions(provider, current.model).maxTemperature)
        : defaults.temperature,
    maxBatchChars: Number.isFinite(maxBatchChars) && maxBatchChars >= 200 ? maxBatchChars : defaults.maxBatchChars,
    profiles: { ...cleanProfiles(profiles), [provider]: current },
  };
}

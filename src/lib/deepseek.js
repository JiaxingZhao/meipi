// OpenAI 兼容接口的调用（DeepSeek、智谱 GLM、通义千问）：请求体、重试、超时、错误。
// 接口：POST <baseUrl>/chat/completions。文件名沿用 deepseek.js，避免改一堆 import。
// 随服务商和模型变化的请求参数在 providers.js 里，选 DeepSeek 时请求体和之前逐字相同。
// fetch 通过参数注入，测试里一律用 mock，不会调用真实接口。

import { normalizeUsage, requestOptions } from './providers.js';

export class ApiError extends Error {
  // status：HTTP 状态码；没有拿到响应（超时、网络错误）时为 0。
  // code：http、timeout、network、bad_response 之一。
  constructor(status, message, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || (status ? 'http' : 'network');
  }
}

// 可重试的状态码。401、400 等不重试。
const RETRY_STATUS = new Set([429, 500, 502, 503]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractErrorMessage(text, status) {
  try {
    const data = JSON.parse(text);
    const msg = data && data.error && data.error.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  } catch {
    // 响应体不是 json，用状态码兜底
  }
  return `HTTP ${status}`;
}

// 参数里 retryDelays 和 sleep 是方案之外增加的，为了测试里不用真等 1 秒和 3 秒。
// provider：服务商 id（见 providers.js），不认识的按 deepseek。timeoutMs 不传时用该服务商和模型的默认值。
// 思考模型的 max_tokens 要加上思考的余量，temperature 超过服务商的上限时截到上限。
// 没有传 maxTokens 或 temperature 时保持原样（请求体里就没有这个字段），不替调用方补值。
export async function chatJson({
  baseUrl,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  provider = 'deepseek',
  fetchImpl = fetch,
  timeoutMs,
  retryDelays = [1000, 3000],
  sleep = defaultSleep,
}) {
  const opts = requestOptions(provider, model);
  const timeout = timeoutMs ?? opts.timeoutMs;
  const url = String(baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
  const body = JSON.stringify({
    model,
    messages,
    ...opts.body,
    max_tokens: opts.extraMaxTokens && typeof maxTokens === 'number' ? maxTokens + opts.extraMaxTokens : maxTokens,
    temperature: typeof temperature === 'number' && temperature > opts.maxTemperature ? opts.maxTemperature : temperature,
    stream: false,
  });
  const started = Date.now();

  // 一次请求（含读取响应体），超时由 AbortController 实现。
  const once = async () => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    let status;
    let text;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal: controller.signal,
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      if (timedOut) throw new ApiError(0, `请求超时（${timeout} ms）`, 'timeout');
      throw new ApiError(0, `网络错误：${err && err.message ? err.message : err}`, 'network');
    } finally {
      clearTimeout(timer);
    }

    if (status < 200 || status >= 300) {
      throw new ApiError(status, extractErrorMessage(text, status), 'http');
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiError(status, '响应不是合法的 json', 'bad_response');
    }
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    if (!choice) throw new ApiError(status, '响应里没有 choices', 'bad_response');
    const content = choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
    // 思考内容在 message.reasoning_content，这里不取：它不进对话历史，也不参与解析
    const usage = normalizeUsage(data.usage);
    return {
      content,
      finishReason: choice.finish_reason ?? null,
      usage,
      reasoningTokens: usage.reasoning_tokens ?? 0,
    };
  };

  for (let attempt = 0; ; attempt++) {
    try {
      const result = await once();
      return { ...result, ms: Date.now() - started };
    } catch (err) {
      const retryable = err instanceof ApiError && RETRY_STATUS.has(err.status);
      if (retryable && attempt < retryDelays.length) {
        await sleep(retryDelays[attempt]);
        continue;
      }
      throw err;
    }
  }
}

// 发一个很小的请求检查 key、地址、模型名是否可用。不抛异常，返回 { ok, ms, error }。
export async function testConnection(settings, fetchImpl) {
  if (!settings || !settings.apiKey) return { ok: false, ms: 0, error: '还没有填写 API key' };
  const started = Date.now();
  // 会思考的模型（max_tokens 要加余量的那些）哪怕只回一个很短的 json，也要先思考一阵，超时放宽一些
  const thinks = requestOptions(settings.provider, settings.model).extraMaxTokens > 0;
  try {
    const r = await chatJson({
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      messages: [{ role: 'user', content: '只回复 json：{"ok":true}' }],
      maxTokens: 20,
      temperature: 0,
      provider: settings.provider,
      fetchImpl,
      timeoutMs: thinks ? 60000 : 30000,
    });
    return { ok: true, ms: r.ms, error: null };
  } catch (err) {
    const prefix = err instanceof ApiError && err.status ? `${err.status} ` : '';
    return { ok: false, ms: Date.now() - started, error: prefix + (err && err.message ? err.message : String(err)) };
  }
}

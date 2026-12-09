// DeepSeek 接口调用：请求体、重试、超时、错误。
// 接口与 OpenAI 兼容：POST <baseUrl>/chat/completions。
// fetch 通过参数注入，测试里一律用 mock，不会调用真实接口。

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
export async function chatJson({
  baseUrl,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  fetchImpl = fetch,
  timeoutMs = 120000,
  retryDelays = [1000, 3000],
  sleep = defaultSleep,
}) {
  const url = String(baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
  const body = JSON.stringify({
    model,
    messages,
    // 思考模式默认是开着的，必须显式关掉，temperature 才会生效
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
    max_tokens: maxTokens,
    temperature,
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
    }, timeoutMs);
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
      if (timedOut) throw new ApiError(0, `请求超时（${timeoutMs} ms）`, 'timeout');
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
    return {
      content,
      finishReason: choice.finish_reason ?? null,
      usage: data.usage || {},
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
  try {
    const r = await chatJson({
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      messages: [{ role: 'user', content: '只回复 json：{"ok":true}' }],
      maxTokens: 20,
      temperature: 0,
      fetchImpl,
      timeoutMs: 30000,
    });
    return { ok: true, ms: r.ms, error: null };
  } catch (err) {
    const prefix = err instanceof ApiError && err.status ? `${err.status} ` : '';
    return { ok: false, ms: Date.now() - started, error: prefix + (err && err.message ? err.message : String(err)) };
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatJson, testConnection, ApiError } from '../src/lib/deepseek.js';
import { DEFAULT_SETTINGS } from '../src/lib/config.js';

function okBody(content = '{"ok":true}', extra = {}) {
  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 },
    ...extra,
  };
}

function res(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
}

// 按顺序返回预设响应的 mock fetch，同时记录每次调用。
function mockFetch(...responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof next === 'function' ? next(url, init) : next.clone ? next.clone() : next;
  };
  fn.calls = calls;
  return fn;
}

const base = {
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  messages: [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U' },
  ],
  maxTokens: 6000,
  temperature: 0.3,
};

test('temperature 默认值是 0，请求体里写的是 0（不会因为 0 是假值而被丢掉或换成别的值）', async () => {
  assert.equal(DEFAULT_SETTINGS.temperature, 0);
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...base, temperature: DEFAULT_SETTINGS.temperature, fetchImpl });
  const { body } = fetchImpl.calls[0];
  assert.ok(Object.hasOwn(body, 'temperature'));
  assert.strictEqual(body.temperature, 0);
});

test('请求体：模型、thinking 关闭、json_object、max_tokens、temperature、stream', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...base, fetchImpl });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init, body } = fetchImpl.calls[0];
  assert.equal(url, 'https://api.deepseek.com/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer sk-test');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(body.model, 'deepseek-flash');
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.max_tokens, 6000);
  assert.equal(body.temperature, 0.3);
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages, base.messages);
  assert.ok(init.signal instanceof AbortSignal);
});

test('baseUrl 末尾的斜杠会被去掉', async () => {
  for (const baseUrl of ['https://x.example.com/', 'https://x.example.com//']) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...base, baseUrl, fetchImpl });
    assert.equal(fetchImpl.calls[0].url, 'https://x.example.com/chat/completions');
  }
});

test('返回 content、finishReason、usage、ms', async () => {
  const fetchImpl = mockFetch(res(200, okBody('{"a":1}')));
  const r = await chatJson({ ...base, fetchImpl });
  assert.equal(r.content, '{"a":1}');
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.usage.prompt_cache_hit_tokens, 60);
  assert.equal(r.usage.completion_tokens, 20);
  assert.equal(typeof r.ms, 'number');
});

test('content 全是空格时原样返回，finishReason 仍是 stop（由调用方判断并重试）', async () => {
  const fetchImpl = mockFetch(res(200, okBody('   \n  ')));
  const r = await chatJson({ ...base, fetchImpl });
  assert.equal(r.content, '   \n  ');
  assert.equal(r.finishReason, 'stop');
});

test('finish_reason 为 length 时原样返回', async () => {
  const body = okBody('{"par');
  body.choices[0].finish_reason = 'length';
  const r = await chatJson({ ...base, fetchImpl: mockFetch(res(200, body)) });
  assert.equal(r.finishReason, 'length');
});

test('429 会重试，间隔 1s 和 3s，第三次成功', async () => {
  const fetchImpl = mockFetch(res(429, { error: { message: 'rate limited' } }), res(429, {}), res(200, okBody()));
  const sleeps = [];
  const r = await chatJson({ ...base, fetchImpl, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(fetchImpl.calls.length, 3);
  assert.deepEqual(sleeps, [1000, 3000]);
  assert.equal(r.content, '{"ok":true}');
});

test('重试次数用完后抛出 ApiError，一共请求 3 次', async () => {
  const fetchImpl = mockFetch(res(429, { error: { message: 'too many' } }));
  const sleeps = [];
  await assert.rejects(
    chatJson({ ...base, fetchImpl, sleep: async (ms) => sleeps.push(ms) }),
    (err) => err instanceof ApiError && err.status === 429 && err.message === 'too many',
  );
  assert.equal(fetchImpl.calls.length, 3);
  assert.deepEqual(sleeps, [1000, 3000]);
});

test('500、502、503 也会重试', async () => {
  const fetchImpl = mockFetch(res(500, {}), res(502, {}), res(503, {}));
  await assert.rejects(chatJson({ ...base, fetchImpl, sleep: async () => {} }), (err) => err.status === 503);
  assert.equal(fetchImpl.calls.length, 3);

  const ok = mockFetch(res(503, {}), res(200, okBody()));
  await chatJson({ ...base, fetchImpl: ok, sleep: async () => {} });
  assert.equal(ok.calls.length, 2);
});

test('401 不重试，message 优先用响应体里的 error.message', async () => {
  const fetchImpl = mockFetch(res(401, { error: { message: 'Authentication Fails' } }));
  let slept = false;
  await assert.rejects(
    chatJson({ ...base, fetchImpl, sleep: async () => (slept = true) }),
    (err) => err instanceof ApiError && err.status === 401 && err.message === 'Authentication Fails' && err.code === 'http',
  );
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(slept, false);
});

test('其他 4xx 不重试；响应体不是 json 时 message 用状态码兜底', async () => {
  const fetchImpl = mockFetch(res(400, 'Bad Request'));
  await assert.rejects(chatJson({ ...base, fetchImpl }), (err) => err.status === 400 && err.message === 'HTTP 400');
  assert.equal(fetchImpl.calls.length, 1);
});

test('超时：AbortController 中止请求，抛出 timeout 错误且不重试', async () => {
  let aborted = false;
  const fetchImpl = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('The operation was aborted', 'AbortError'));
      });
    });
  let slept = false;
  await assert.rejects(
    chatJson({ ...base, fetchImpl, timeoutMs: 20, sleep: async () => (slept = true) }),
    (err) => err instanceof ApiError && err.code === 'timeout' && err.status === 0,
  );
  assert.equal(aborted, true);
  assert.equal(slept, false);
});

test('网络错误：抛出 network 错误', async () => {
  const fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(
    chatJson({ ...base, fetchImpl }),
    (err) => err instanceof ApiError && err.code === 'network' && err.message.includes('Failed to fetch'),
  );
});

test('2xx 但响应不是合法结构时抛出 bad_response', async () => {
  await assert.rejects(chatJson({ ...base, fetchImpl: mockFetch(res(200, 'not json')) }), (err) => err.code === 'bad_response');
  await assert.rejects(chatJson({ ...base, fetchImpl: mockFetch(res(200, { choices: [] })) }), (err) => err.code === 'bad_response');
});

test('testConnection：成功返回 ok 和耗时，请求体很小', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  const r = await testConnection({ apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }, fetchImpl);
  assert.equal(r.ok, true);
  assert.equal(typeof r.ms, 'number');
  const { body } = fetchImpl.calls[0];
  assert.equal(body.max_tokens, 20);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.messages.length, 1);
  assert.ok(body.messages[0].content.includes('json'));
});

test('testConnection：失败时不抛异常，返回错误信息', async () => {
  const fetchImpl = mockFetch(res(401, { error: { message: 'Authentication Fails' } }));
  const r = await testConnection({ apiKey: 'bad', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }, fetchImpl);
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('401'));
  assert.ok(r.error.includes('Authentication Fails'));
  assert.equal(fetchImpl.calls.length, 1);
});

test('testConnection：没有 key 时不发请求', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  const r = await testConnection({ apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'm' }, fetchImpl);
  assert.equal(r.ok, false);
  assert.equal(fetchImpl.calls.length, 0);
});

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

// ---------- v0.17：服务商（DeepSeek、智谱 GLM） ----------

// v0.16 之前 chatJson 拼请求体的写法，原样抄在这里：选 DeepSeek 时请求体必须和它逐字相同。
function legacyBody({ model, messages, maxTokens, temperature }) {
  return JSON.stringify({
    model,
    messages,
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
    max_tokens: maxTokens,
    temperature,
    stream: false,
  });
}

const glmBase = { ...base, baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'glm-test-key', model: 'glm-5.3-flash', provider: 'glm' };

test('deepseek：请求体字符串和之前逐字相同（不传 provider、传 deepseek、传不认识的都一样）', async () => {
  for (const extra of [{}, { provider: 'deepseek' }, { provider: 'nope' }, { provider: undefined }]) {
    for (const temperature of [0, 0.3, 1.5, 2]) {
      const fetchImpl = mockFetch(res(200, okBody()));
      await chatJson({ ...base, temperature, ...extra, fetchImpl });
      assert.equal(fetchImpl.calls[0].init.body, legacyBody({ ...base, temperature }));
    }
  }
});

test('deepseek：没传 temperature 或 maxTokens 时和之前一样，请求体里没有这个字段', async () => {
  const noTemp = mockFetch(res(200, okBody()));
  await chatJson({ ...base, temperature: undefined, fetchImpl: noTemp });
  assert.equal(noTemp.calls[0].init.body, legacyBody({ ...base, temperature: undefined }));
  assert.ok(!Object.hasOwn(noTemp.calls[0].body, 'temperature'));
  const noMax = mockFetch(res(200, okBody()));
  await chatJson({ ...base, maxTokens: undefined, fetchImpl: noMax });
  assert.equal(noMax.calls[0].init.body, legacyBody({ ...base, maxTokens: undefined }));
  assert.ok(!Object.hasOwn(noMax.calls[0].body, 'max_tokens'));
});

test('deepseek：temperature 超过 2 时截到 2', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...base, temperature: 3, fetchImpl });
  assert.equal(fetchImpl.calls[0].body.temperature, 2);
});

test('glm-5.3 系列：不传 thinking，reasoning_effort 是 low，json_object，max_tokens 多 8000', async () => {
  for (const model of ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3', 'glm-5.4']) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...glmBase, model, fetchImpl });
    const { url, init, body } = fetchImpl.calls[0];
    assert.equal(url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer glm-test-key');
    assert.equal(body.model, model);
    assert.ok(!Object.hasOwn(body, 'thinking'), model);
    assert.equal(body.reasoning_effort, 'low');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.max_tokens, 6000 + 8000);
    assert.equal(body.temperature, 0.3);
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages, base.messages);
    // key 只在请求头里，不在请求体里
    assert.ok(!init.body.includes('glm-test-key'));
  }
});

test('glm-5.2：thinking 设为 disabled，不传 response_format 和 reasoning_effort，max_tokens 不加', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...glmBase, model: 'glm-5.2', fetchImpl });
  const { body } = fetchImpl.calls[0];
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.ok(!Object.hasOwn(body, 'response_format'));
  assert.ok(!Object.hasOwn(body, 'reasoning_effort'));
  assert.equal(body.max_tokens, 6000);
});

test('glm-4.7-flash：不传 thinking、response_format、reasoning_effort，max_tokens 多 8000', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...glmBase, model: 'glm-4.7-flash', fetchImpl });
  const { body } = fetchImpl.calls[0];
  assert.deepEqual(Object.keys(body), ['model', 'messages', 'max_tokens', 'temperature', 'stream']);
  assert.equal(body.max_tokens, 14000);
});

test('glm：temperature 截到 1，0 和 1 以内的值不变', async () => {
  for (const [given, sent] of [[0, 0], [0.7, 0.7], [1, 1], [1.5, 1], [2, 1]]) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...glmBase, temperature: given, fetchImpl });
    assert.strictEqual(fetchImpl.calls[0].body.temperature, sent, String(given));
  }
});

test('glm：usage 统一成 DeepSeek 的字段，思考的 token 单独给出', async () => {
  const body = okBody('{"ok":true}', {
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 900,
      total_tokens: 1900,
      prompt_tokens_details: { cached_tokens: 700 },
      completion_tokens_details: { reasoning_tokens: 800 },
    },
  });
  body.choices[0].message.reasoning_content = '先想一想……';
  const r = await chatJson({ ...glmBase, fetchImpl: mockFetch(res(200, body)) });
  assert.equal(r.usage.prompt_cache_hit_tokens, 700);
  assert.equal(r.usage.prompt_cache_miss_tokens, 300);
  assert.equal(r.usage.completion_tokens, 900);
  assert.equal(r.usage.reasoning_tokens, 800);
  assert.equal(r.reasoningTokens, 800);
  // 正文是 content，思考内容不会混进来
  assert.equal(r.content, '{"ok":true}');
});

test('没有思考时 reasoningTokens 是 0；响应里没有 usage 时 usage 是空对象', async () => {
  const r = await chatJson({ ...base, fetchImpl: mockFetch(res(200, okBody())) });
  assert.equal(r.reasoningTokens, 0);
  assert.equal(r.usage.prompt_cache_hit_tokens, 60);
  const noUsage = okBody();
  delete noUsage.usage;
  const r2 = await chatJson({ ...base, fetchImpl: mockFetch(res(200, noUsage)) });
  assert.deepEqual(r2.usage, {});
  assert.equal(r2.reasoningTokens, 0);
});

test('glm：content 为空（思考用光了 max_tokens）时 content 是空串，finishReason 是 length', async () => {
  const body = okBody('');
  body.choices[0].finish_reason = 'length';
  body.choices[0].message.reasoning_content = '想了很多……';
  const r = await chatJson({ ...glmBase, fetchImpl: mockFetch(res(200, body)) });
  assert.equal(r.content, '');
  assert.equal(r.finishReason, 'length');
});

test('超时：不传 timeoutMs 时用该模型的默认值，传了就用传的', async () => {
  const hang = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  // 传了 timeoutMs：错误信息里是传的值
  await assert.rejects(chatJson({ ...glmBase, fetchImpl: hang, timeoutMs: 15 }), (err) => err.code === 'timeout' && err.message.includes('15 ms'));
  // 没传：思考模型 180000 ms，用假的 setTimeout 记下设的时长，不真的等
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, 0, ...rest);
  };
  try {
    await assert.rejects(chatJson({ ...glmBase, fetchImpl: hang }), (err) => err.code === 'timeout' && err.message.includes('180000 ms'));
    await assert.rejects(chatJson({ ...glmBase, model: 'glm-5.2', fetchImpl: hang }), (err) => err.message.includes('120000 ms'));
    await assert.rejects(chatJson({ ...base, fetchImpl: hang }), (err) => err.message.includes('120000 ms'));
  } finally {
    globalThis.setTimeout = real;
  }
  assert.deepEqual(delays, [180000, 120000, 120000]);
});

test('glm：401 的错误信息取 error.message，不重试', async () => {
  const fetchImpl = mockFetch(res(401, { error: { code: '1002', message: 'Authorization Token非法' } }));
  await assert.rejects(chatJson({ ...glmBase, fetchImpl }), (err) => err.status === 401 && err.message === 'Authorization Token非法');
  assert.equal(fetchImpl.calls.length, 1);
});

test('testConnection：provider 传给 chatJson，glm-5.3 的请求体带思考余量', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  const r = await testConnection({ provider: 'glm', apiKey: 'k', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash' }, fetchImpl);
  assert.equal(r.ok, true);
  assert.equal(fetchImpl.calls[0].url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  const { body } = fetchImpl.calls[0];
  assert.equal(body.max_tokens, 20 + 8000);
  assert.ok(!Object.hasOwn(body, 'thinking'));
  assert.equal(body.reasoning_effort, 'low');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.temperature, 0);
  assert.ok(body.messages[0].content.includes('json'));
});

test('testConnection：超时 deepseek 和不思考的模型 30 秒，会思考的模型放宽到 60 秒', async () => {
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, ms, ...rest);
  };
  try {
    const cases = [
      [{ apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }, 30000],
      [{ provider: 'glm', apiKey: 'k', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.2' }, 30000],
      [{ provider: 'glm', apiKey: 'k', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash' }, 60000],
      [{ provider: 'glm', apiKey: 'k', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash' }, 60000],
    ];
    for (const [settings, expected] of cases) {
      delays.length = 0;
      const r = await testConnection(settings, mockFetch(res(200, okBody())));
      assert.equal(r.ok, true);
      assert.deepEqual(delays, [expected], `${settings.provider} ${settings.model}`);
    }
  } finally {
    globalThis.setTimeout = real;
  }
});

test('testConnection：glm-5.2 关思考、不加余量；没有 provider 时按 deepseek', async () => {
  const glm52 = mockFetch(res(200, okBody()));
  await testConnection({ provider: 'glm', apiKey: 'k', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.2' }, glm52);
  assert.equal(glm52.calls[0].body.max_tokens, 20);
  assert.deepEqual(glm52.calls[0].body.thinking, { type: 'disabled' });
  assert.ok(!Object.hasOwn(glm52.calls[0].body, 'response_format'));
  const legacy = mockFetch(res(200, okBody()));
  await testConnection({ apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }, legacy);
  assert.equal(legacy.calls[0].init.body, legacyBody({ model: 'deepseek-flash', messages: [{ role: 'user', content: '只回复 json：{"ok":true}' }], maxTokens: 20, temperature: 0 }));
});

// ---------- v0.18：通义千问（阿里云百炼） ----------

const qwenBase = {
  ...base,
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKey: 'qwen-test-key',
  model: 'qwen3.8-flash',
  provider: 'qwen',
};

test('qwen：请求地址、请求头和请求体字符串（字段顺序固定：model、messages、enable_thinking、response_format、max_tokens、temperature、stream）', async () => {
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...qwenBase, fetchImpl });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer qwen-test-key');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(
    init.body,
    JSON.stringify({
      model: 'qwen3.8-flash',
      messages: base.messages,
      enable_thinking: false,
      response_format: { type: 'json_object' },
      max_tokens: 6000,
      temperature: 0.3,
      stream: false,
    }),
  );
  // key 只在请求头里，不在请求体里
  assert.ok(!init.body.includes('qwen-test-key'));
});

test('qwen：业务空间地址（末尾有斜杠也行）拼出的 URL 正确', async () => {
  for (const baseUrl of ['https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/']) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...qwenBase, baseUrl, fetchImpl });
    assert.equal(fetchImpl.calls[0].url, 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  }
});

test('qwen：qwen 开头的模型都关思考、json_object，max_tokens 不加余量；模型名大小写和空格不影响', async () => {
  for (const model of ['qwen3.8-flash', 'qwen-flash', 'qwen3.7-plus', 'qwen-plus', 'qwen-max', 'qwen4-max', 'Qwen-Plus']) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...qwenBase, model, fetchImpl });
    const { body } = fetchImpl.calls[0];
    assert.equal(body.enable_thinking, false, model);
    assert.deepEqual(body.response_format, { type: 'json_object' }, model);
    assert.equal(body.max_tokens, 6000, model);
    assert.ok(!Object.hasOwn(body, 'thinking') && !Object.hasOwn(body, 'reasoning_effort'), model);
  }
  const spaced = mockFetch(res(200, okBody()));
  await chatJson({ ...qwenBase, model: '  QWEN-FLASH  ', fetchImpl: spaced });
  assert.equal(spaced.calls[0].body.enable_thinking, false);
  assert.equal(spaced.calls[0].body.model, '  QWEN-FLASH  ');
});

test('qwen：不是 qwen 开头的模型不传 enable_thinking 和 response_format，max_tokens 多 8000', async () => {
  for (const model of ['glm-5.3', 'deepseek-v3', 'kimi-k2']) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...qwenBase, model, fetchImpl });
    const { body } = fetchImpl.calls[0];
    assert.deepEqual(Object.keys(body), ['model', 'messages', 'max_tokens', 'temperature', 'stream'], model);
    assert.equal(body.max_tokens, 6000 + 8000, model);
  }
});

test('qwen：temperature 截到 1.9，0、1.5、1.9 不变；没传 maxTokens 或 temperature 时请求体里没有这个字段', async () => {
  for (const [given, sent] of [[0, 0], [0.7, 0.7], [1.5, 1.5], [1.9, 1.9], [2, 1.9], [5, 1.9]]) {
    const fetchImpl = mockFetch(res(200, okBody()));
    await chatJson({ ...qwenBase, temperature: given, fetchImpl });
    assert.strictEqual(fetchImpl.calls[0].body.temperature, sent, String(given));
  }
  const fetchImpl = mockFetch(res(200, okBody()));
  await chatJson({ ...qwenBase, temperature: undefined, maxTokens: undefined, fetchImpl });
  assert.deepEqual(Object.keys(fetchImpl.calls[0].body), ['model', 'messages', 'enable_thinking', 'response_format', 'stream']);
});

test('qwen：usage 里的 cached_tokens 统一成命中数；没有思考，reasoningTokens 是 0', async () => {
  const usage = { prompt_tokens: 3000, completion_tokens: 400, total_tokens: 3400, prompt_tokens_details: { cached_tokens: 2048 } };
  const fetchImpl = mockFetch(res(200, okBody('{"ok":true}', { usage })));
  const r = await chatJson({ ...qwenBase, fetchImpl });
  assert.equal(r.content, '{"ok":true}');
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.usage.prompt_cache_hit_tokens, 2048);
  assert.equal(r.usage.prompt_cache_miss_tokens, 952);
  assert.equal(r.usage.completion_tokens, 400);
  assert.equal(r.reasoningTokens, 0);
});

test('qwen：超时的默认值，qwen 开头的模型 120000 ms，其他模型 180000 ms', async () => {
  const hang = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, 0, ...rest);
  };
  try {
    await assert.rejects(chatJson({ ...qwenBase, fetchImpl: hang }), (err) => err.code === 'timeout' && err.message.includes('120000 ms'));
    await assert.rejects(chatJson({ ...qwenBase, model: 'glm-5.3', fetchImpl: hang }), (err) => err.code === 'timeout' && err.message.includes('180000 ms'));
  } finally {
    globalThis.setTimeout = real;
  }
  assert.deepEqual(delays, [120000, 180000]);
});

test('qwen：401 的错误信息取 error.message，不重试；429 会重试', async () => {
  const unauthorized = mockFetch(res(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key provided.' } }));
  await assert.rejects(chatJson({ ...qwenBase, fetchImpl: unauthorized }), (err) => err.status === 401 && err.message === 'Incorrect API key provided.');
  assert.equal(unauthorized.calls.length, 1);
  const limited = mockFetch(res(429, { error: { message: 'Requests rate limit exceeded' } }), res(200, okBody()));
  const r = await chatJson({ ...qwenBase, fetchImpl: limited, retryDelays: [0], sleep: async () => {} });
  assert.equal(limited.calls.length, 2);
  assert.equal(r.content, '{"ok":true}');
});

test('testConnection：qwen 开头的模型关思考、不加余量，超时 30 秒；其他模型加余量，超时 60 秒', async () => {
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return real(fn, ms, ...rest);
  };
  try {
    const qwen = mockFetch(res(200, okBody()));
    const r = await testConnection({ provider: 'qwen', apiKey: 'k', baseUrl: qwenBase.baseUrl, model: 'qwen3.8-flash' }, qwen);
    assert.equal(r.ok, true);
    assert.equal(qwen.calls[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    const { body } = qwen.calls[0];
    assert.equal(body.max_tokens, 20);
    assert.equal(body.enable_thinking, false);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.temperature, 0);
    assert.ok(body.messages[0].content.includes('json'));
    assert.deepEqual(delays, [30000]);

    delays.length = 0;
    const other = mockFetch(res(200, okBody()));
    await testConnection({ provider: 'qwen', apiKey: 'k', baseUrl: qwenBase.baseUrl, model: 'glm-5.3' }, other);
    assert.equal(other.calls[0].body.max_tokens, 20 + 8000);
    assert.ok(!Object.hasOwn(other.calls[0].body, 'enable_thinking'));
    assert.deepEqual(delays, [60000]);
  } finally {
    globalThis.setTimeout = real;
  }
});

test('testConnection：qwen 失败时带状态码和接口返回的说明，不抛异常', async () => {
  const r = await testConnection(
    { provider: 'qwen', apiKey: 'k', baseUrl: qwenBase.baseUrl, model: 'qwen-flash' },
    mockFetch(res(401, { error: { message: 'Incorrect API key provided.' } })),
  );
  assert.equal(r.ok, false);
  assert.equal(r.error, '401 Incorrect API key provided.');
});

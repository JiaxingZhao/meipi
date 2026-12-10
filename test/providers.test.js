import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, PROVIDER_IDS, resolveProvider, requestOptions, priceOf, normalizeUsage } from '../src/lib/providers.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, MODEL_OPTIONS } from '../src/lib/config.js';

test('服务商表：deepseek 沿用原来的地址、模型和候选模型，glm 用智谱的 paas/v4 地址', () => {
  assert.deepEqual(PROVIDER_IDS, ['deepseek', 'glm']);
  for (const id of PROVIDER_IDS) {
    const p = PROVIDERS[id];
    assert.equal(p.id, id);
    assert.ok(p.name && p.baseUrl.startsWith('https://') && p.currency && p.keyPlaceholder);
    // 默认模型在候选里，请求地址拼出来是 <baseUrl>/chat/completions，所以 baseUrl 末尾不能有斜杠
    assert.ok(p.models.includes(p.model), id);
    assert.ok(!p.baseUrl.endsWith('/'), id);
  }
  assert.equal(PROVIDERS.deepseek.baseUrl, DEFAULT_BASE_URL);
  assert.equal(PROVIDERS.deepseek.model, DEFAULT_MODEL);
  assert.deepEqual(PROVIDERS.deepseek.models, MODEL_OPTIONS);
  assert.equal(PROVIDERS.glm.baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(PROVIDERS.glm.model, 'glm-5.3-flash');
  assert.deepEqual(PROVIDERS.glm.models, ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-4.7-flash', 'glm-5.2', 'glm-5.3', 'glm-5.4']);
});

test('resolveProvider：认识的返回自己，不认识的（包括没有、类型不对、原型上的名字）一律是 deepseek', () => {
  assert.equal(resolveProvider('deepseek'), 'deepseek');
  assert.equal(resolveProvider('glm'), 'glm');
  for (const bad of [undefined, null, '', 'openai', 'GLM', 5, {}, [], 'constructor', 'toString', '__proto__']) {
    assert.equal(resolveProvider(bad), 'deepseek', String(bad));
  }
});

test('requestOptions：deepseek 关思考、要 json_object，没有 token 余量，temperature 上限 2，超时 2 分钟', () => {
  for (const model of ['deepseek-flash', 'deepseek-v4-pro', '', undefined]) {
    assert.deepEqual(requestOptions('deepseek', model), {
      body: { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } },
      extraMaxTokens: 0,
      maxTemperature: 2,
      timeoutMs: 120000,
    });
  }
  // 不认识的服务商按 deepseek；哪怕模型名长得像 glm
  assert.deepEqual(requestOptions('nope', 'glm-5.3'), requestOptions('deepseek', 'deepseek-flash'));
  assert.deepEqual(requestOptions(undefined, 'glm-5.3'), requestOptions('deepseek', 'deepseek-flash'));
});

test('requestOptions：glm-5.3 及以上不传 thinking，思考强度 low，json_object，max_tokens 多 8000，超时 3 分钟', () => {
  for (const model of ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.4', 'glm-5.10', 'glm-6', 'glm-6.0-x', 'GLM-5.3-Flash', '  glm-5.4  ']) {
    const o = requestOptions('glm', model);
    assert.deepEqual(o.body, { reasoning_effort: 'low', response_format: { type: 'json_object' } }, model);
    assert.ok(!('thinking' in o.body), model);
    assert.equal(o.extraMaxTokens, 8000, model);
    assert.equal(o.maxTemperature, 1, model);
    assert.equal(o.timeoutMs, 180000, model);
  }
});

test('requestOptions：glm-5.1、5.2 关思考、不传 response_format，没有 token 余量', () => {
  for (const model of ['glm-5.1', 'glm-5.2', 'glm-5.2-air', 'GLM-5.2']) {
    assert.deepEqual(requestOptions('glm', model), {
      body: { thinking: { type: 'disabled' } },
      extraMaxTokens: 0,
      maxTemperature: 1,
      timeoutMs: 120000,
    }, model);
  }
});

test('requestOptions：其他 glm 模型（5.0 以下、解析不出版本）什么都不传，max_tokens 多 8000', () => {
  for (const model of ['glm-4.7', 'glm-4.7-flash', 'glm-4.5-air', 'glm-5', 'glm-5.0', 'glm-4v', 'glm-x', 'abc', '', undefined, null]) {
    assert.deepEqual(requestOptions('glm', model), {
      body: {},
      extraMaxTokens: 8000,
      maxTemperature: 1,
      timeoutMs: 180000,
    }, String(model));
  }
});

test('requestOptions：每次返回新对象，改了返回值不影响下一次', () => {
  const a = requestOptions('deepseek', 'x');
  a.body.thinking.type = 'enabled';
  a.body.extra = 1;
  assert.deepEqual(requestOptions('deepseek', 'x').body, { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } });
  const b = requestOptions('glm', 'glm-5.3');
  b.body.response_format.type = 'text';
  assert.equal(requestOptions('glm', 'glm-5.3').body.response_format.type, 'json_object');
});

test('priceOf：deepseek 所有模型共用非高峰价，货币是 $', () => {
  for (const model of ['deepseek-flash', 'deepseek-v4-pro', 'whatever', '']) {
    assert.deepEqual(priceOf('deepseek', model), { miss: 0.15, hit: 0.003, out: 0.6, currency: '$' }, model);
  }
  assert.deepEqual(priceOf(undefined, 'deepseek-flash'), { miss: 0.15, hit: 0.003, out: 0.6, currency: '$' });
});

test('priceOf：glm 按模型查表，货币是 ¥，模型名不分大小写、忽略首尾空格', () => {
  assert.deepEqual(priceOf('glm', 'glm-5.3-flash'), { miss: 0.8, hit: 0.23, out: 2.8, currency: '¥' });
  assert.deepEqual(priceOf('glm', 'glm-5.3-flashx'), { miss: 2, hit: 0.57, out: 7, currency: '¥' });
  assert.deepEqual(priceOf('glm', ' GLM-5.3-Flash '), { miss: 0.8, hit: 0.23, out: 2.8, currency: '¥' });
  for (const model of ['glm-5.2', 'glm-5.3', 'glm-5.4']) {
    assert.deepEqual(priceOf('glm', model), { miss: 8, hit: 2, out: 28, currency: '¥' }, model);
  }
  // 免费模型：价格是 0，不是 null（要显示 ¥0.0000，而不是不估算）
  assert.deepEqual(priceOf('glm', 'glm-4.7-flash'), { miss: 0, hit: 0, out: 0, currency: '¥' });
});

test('priceOf：glm 表里没有的模型返回 null，不估算', () => {
  for (const model of ['glm-5.1', 'glm-4.7', 'my-model', '', undefined, 'constructor', 'toString', '__proto__']) {
    assert.equal(priceOf('glm', model), null, String(model));
  }
});

test('priceOf：返回的是副本，改了不影响价格表', () => {
  const p = priceOf('glm', 'glm-5.3');
  p.miss = 999;
  assert.equal(priceOf('glm', 'glm-5.3').miss, 8);
  const d = priceOf('deepseek', 'x');
  d.out = 999;
  assert.equal(priceOf('deepseek', 'x').out, 0.6);
});

test('normalizeUsage：DeepSeek 的字段原样保留', () => {
  const raw = { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 };
  assert.deepEqual(normalizeUsage(raw), { ...raw, reasoning_tokens: 0 });
  // 命中数是 0 也是"有"，不能被当成没有而去读别的字段
  const zero = { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } };
  const n = normalizeUsage(zero);
  assert.equal(n.prompt_cache_hit_tokens, 0);
  assert.equal(n.prompt_cache_miss_tokens, 100);
});

test('normalizeUsage：智谱的 cached_tokens 换成命中数，未命中数用 prompt_tokens 减去命中数', () => {
  const raw = {
    prompt_tokens: 1000,
    completion_tokens: 900,
    total_tokens: 1900,
    prompt_tokens_details: { cached_tokens: 700 },
    completion_tokens_details: { reasoning_tokens: 800 },
  };
  const n = normalizeUsage(raw);
  assert.equal(n.prompt_cache_hit_tokens, 700);
  assert.equal(n.prompt_cache_miss_tokens, 300);
  assert.equal(n.reasoning_tokens, 800);
  // 原有字段保留，输入的对象不被修改
  assert.equal(n.prompt_tokens, 1000);
  assert.equal(n.completion_tokens, 900);
  assert.deepEqual(n.prompt_tokens_details, { cached_tokens: 700 });
  assert.ok(!('prompt_cache_hit_tokens' in raw));
  assert.notEqual(n, raw);
});

test('normalizeUsage：什么缓存字段都没有时，命中 0、未命中是 prompt_tokens，思考 0', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 50, completion_tokens: 5 }), {
    prompt_tokens: 50,
    completion_tokens: 5,
    prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: 50,
    reasoning_tokens: 0,
  });
  const empty = normalizeUsage({});
  assert.deepEqual(empty, { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 0, reasoning_tokens: 0 });
});

test('normalizeUsage：命中数比 prompt_tokens 还大时，未命中数不会是负数；乱七八糟的值当没有', () => {
  assert.equal(normalizeUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } }).prompt_cache_miss_tokens, 0);
  const n = normalizeUsage({
    prompt_tokens: 'x',
    prompt_cache_hit_tokens: -5,
    prompt_cache_miss_tokens: NaN,
    prompt_tokens_details: { cached_tokens: '7' },
    completion_tokens_details: { reasoning_tokens: -1 },
  });
  assert.equal(n.prompt_cache_hit_tokens, 0);
  assert.equal(n.prompt_cache_miss_tokens, 0);
  assert.equal(n.reasoning_tokens, 0);
  // prompt_tokens_details、completion_tokens_details 不是对象
  const m = normalizeUsage({ prompt_tokens: 20, prompt_tokens_details: null, completion_tokens_details: 'x' });
  assert.deepEqual([m.prompt_cache_hit_tokens, m.prompt_cache_miss_tokens, m.reasoning_tokens], [0, 20, 0]);
});

test('normalizeUsage：raw 不是对象时返回空对象', () => {
  for (const raw of [undefined, null, 5, 'x', true, []]) assert.deepEqual(normalizeUsage(raw), {}, String(raw));
});

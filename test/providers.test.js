import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDERS,
  PROVIDER_IDS,
  resolveProvider,
  requestOptions,
  priceOf,
  normalizeUsage,
  normalizeSettings,
  switchProvider,
  settingsFromForm,
} from '../src/lib/providers.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_SETTINGS, MODEL_OPTIONS } from '../src/lib/config.js';

test('服务商表：deepseek 沿用原来的地址、模型和候选模型，glm 用智谱的 paas/v4 地址', () => {
  assert.deepEqual(PROVIDER_IDS, ['deepseek', 'glm', 'qwen']);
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

// ---------- 设置里的服务商 ----------

test('默认设置：服务商是 deepseek，地址和模型就是 deepseek 的，profiles 是空对象', () => {
  assert.equal(DEFAULT_SETTINGS.provider, 'deepseek');
  assert.equal(DEFAULT_SETTINGS.baseUrl, PROVIDERS.deepseek.baseUrl);
  assert.equal(DEFAULT_SETTINGS.model, PROVIDERS.deepseek.model);
  assert.deepEqual(DEFAULT_SETTINGS.profiles, {});
});

test('服务商表：priceNote 和 modelNote（deepseek 没有模型说明，glm 有）', () => {
  assert.equal(PROVIDERS.deepseek.priceNote, '按非高峰价');
  assert.equal(PROVIDERS.glm.priceNote, '按官方价');
  assert.equal(PROVIDERS.deepseek.modelNote, '');
  assert.ok(PROVIDERS.glm.modelNote.includes('glm-5.3') && PROVIDERS.glm.modelNote.includes('glm-4.7-flash'));
});

test('normalizeSettings：v0.16 及以前的设置（没有 provider、profiles）升级后，原来的 key、地址、模型原样成为 deepseek 的 profile', () => {
  const stored = {
    apiKey: 'sk-old',
    baseUrl: 'https://proxy.example.com/v1',
    model: 'deepseek-v4-pro',
    temperature: 0.5,
    maxBatchChars: 3000,
    autoAnalyze: false,
    pointsScope: 'chapter',
  };
  const s = normalizeSettings(stored, DEFAULT_SETTINGS);
  assert.equal(s.provider, 'deepseek');
  assert.equal(s.apiKey, 'sk-old');
  assert.equal(s.baseUrl, 'https://proxy.example.com/v1');
  assert.equal(s.model, 'deepseek-v4-pro');
  assert.deepEqual(s.profiles, { deepseek: { apiKey: 'sk-old', baseUrl: 'https://proxy.example.com/v1', model: 'deepseek-v4-pro' } });
  // 其他字段不动
  assert.deepEqual([s.temperature, s.maxBatchChars, s.autoAnalyze, s.pointsScope], [0.5, 3000, false, 'chapter']);
  assert.equal(s.highlight, DEFAULT_SETTINGS.highlight);
  // 传进去的对象不被修改
  assert.ok(!('provider' in stored) && !('profiles' in stored));
});

test('normalizeSettings：没有存过设置（undefined、null、数组、字符串）时是默认设置，deepseek 空 key', () => {
  for (const stored of [undefined, null, [], 'x', 5]) {
    const s = normalizeSettings(stored, DEFAULT_SETTINGS);
    assert.equal(s.provider, 'deepseek');
    assert.deepEqual(s.profiles, { deepseek: { apiKey: '', baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL } });
    assert.equal(s.apiKey, '');
    assert.equal(s.temperature, DEFAULT_SETTINGS.temperature);
  }
});

test('normalizeSettings：不认识的 provider 按 deepseek；profiles 不是对象时当空', () => {
  for (const provider of ['openai', '', null, 7, 'constructor']) {
    assert.equal(normalizeSettings({ provider, apiKey: 'k' }, DEFAULT_SETTINGS).provider, 'deepseek', String(provider));
  }
  for (const profiles of [null, [], 'x', 5, undefined]) {
    const s = normalizeSettings({ apiKey: 'k', profiles }, DEFAULT_SETTINGS);
    assert.deepEqual(s.profiles, { deepseek: { apiKey: 'k', baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL } }, String(profiles));
  }
});

test('normalizeSettings：glm 是当前服务商时，顶层的 key、地址、模型是 glm 的，deepseek 的 profile 保留', () => {
  const stored = {
    provider: 'glm',
    apiKey: 'glm-key',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-5.2',
    profiles: {
      deepseek: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
      glm: { apiKey: 'glm-key', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.2' },
    },
  };
  const s = normalizeSettings(stored, DEFAULT_SETTINGS);
  assert.equal(s.provider, 'glm');
  assert.deepEqual([s.apiKey, s.baseUrl, s.model], ['glm-key', 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.2']);
  assert.deepEqual(s.profiles, stored.profiles);
});

test('normalizeSettings：当前服务商的 profile 以顶层的值为准；存储里缺地址或模型时用该服务商的默认值，不借用 deepseek 的', () => {
  const s = normalizeSettings(
    { provider: 'glm', apiKey: 'glm-key', profiles: { glm: { apiKey: 'stale', baseUrl: 'https://stale', model: 'stale' } } },
    DEFAULT_SETTINGS,
  );
  assert.deepEqual([s.apiKey, s.baseUrl, s.model], ['glm-key', PROVIDERS.glm.baseUrl, PROVIDERS.glm.model]);
  assert.deepEqual(s.profiles.glm, { apiKey: 'glm-key', baseUrl: PROVIDERS.glm.baseUrl, model: PROVIDERS.glm.model });
});

test('normalizeSettings：profiles 里不认识的服务商、结构不对的项被丢掉；每项只留三个字段，缺的用默认值', () => {
  const s = normalizeSettings(
    { apiKey: 'k', profiles: { glm: { apiKey: 'g', junk: 1 }, openai: { apiKey: 'o' }, deepseek: null, constructor: {} } },
    DEFAULT_SETTINGS,
  );
  assert.deepEqual(Object.keys(s.profiles).sort(), ['deepseek', 'glm']);
  assert.deepEqual(s.profiles.glm, { apiKey: 'g', baseUrl: PROVIDERS.glm.baseUrl, model: PROVIDERS.glm.model });
});

test('normalizeSettings：每次返回新的 profiles，不会改到默认设置里共用的那一个', () => {
  const a = normalizeSettings({ apiKey: 'k1' }, DEFAULT_SETTINGS);
  a.profiles.glm = { apiKey: 'leak', baseUrl: 'x', model: 'y' };
  a.profiles.deepseek.apiKey = 'leak';
  assert.deepEqual(DEFAULT_SETTINGS.profiles, {});
  const b = normalizeSettings({ apiKey: 'k2' }, DEFAULT_SETTINGS);
  assert.deepEqual(Object.keys(b.profiles), ['deepseek']);
  assert.equal(b.profiles.deepseek.apiKey, 'k2');
  // 整理一遍再整理一遍，结果不变
  assert.deepEqual(normalizeSettings(b, DEFAULT_SETTINGS), b);
});

test('switchProvider：旧服务商的表单值记进 profiles，新服务商没设置过时用默认地址和模型、空 key', () => {
  const r = switchProvider({
    profiles: { deepseek: { apiKey: 'old', baseUrl: 'https://old', model: 'old' } },
    from: 'deepseek',
    to: 'glm',
    form: { apiKey: ' sk-typed ', baseUrl: 'https://proxy.example.com', model: 'deepseek-v4-pro' },
  });
  assert.deepEqual(r.profiles, { deepseek: { apiKey: 'sk-typed', baseUrl: 'https://proxy.example.com', model: 'deepseek-v4-pro' } });
  assert.deepEqual(r.form, { apiKey: '', baseUrl: PROVIDERS.glm.baseUrl, model: PROVIDERS.glm.model });
});

test('switchProvider：新服务商设置过时，表单换成它的值；来回切换不点保存，看到的是切走前表单里的值', () => {
  let profiles = {
    deepseek: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
    glm: { apiKey: 'glm-saved', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' },
  };
  // 在 deepseek 的表单里改了 key 和模型，切到 glm
  let r = switchProvider({ profiles, from: 'deepseek', to: 'glm', form: { apiKey: 'sk-edited', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' } });
  assert.deepEqual(r.form, { apiKey: 'glm-saved', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' });
  profiles = r.profiles;
  // 在 glm 的表单里改了 key，切回 deepseek
  r = switchProvider({ profiles, from: 'glm', to: 'deepseek', form: { apiKey: 'glm-edited', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' } });
  assert.deepEqual(r.form, { apiKey: 'sk-edited', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' });
  assert.equal(r.profiles.glm.apiKey, 'glm-edited');
});

test('switchProvider：传进去的 profiles 不被修改；不认识的服务商按 deepseek；profiles 不是对象也行', () => {
  const profiles = { deepseek: { apiKey: 'a', baseUrl: 'b', model: 'c' } };
  const frozen = structuredClone(profiles);
  switchProvider({ profiles, from: 'deepseek', to: 'glm', form: { apiKey: 'x', baseUrl: '', model: '' } });
  assert.deepEqual(profiles, frozen);
  const r = switchProvider({ profiles: null, from: 'nope', to: 'glm', form: { apiKey: 'x', baseUrl: '', model: '' } });
  assert.deepEqual(r.profiles, { deepseek: { apiKey: 'x', baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL } });
});

const baseForm = { provider: 'deepseek', apiKey: ' sk-1 ', baseUrl: ' https://api.deepseek.com ', model: ' deepseek-flash ', temperature: '0.3', maxBatchChars: '4000' };

test('settingsFromForm：去掉首尾空格，profiles 里所选服务商那一项和表单一致，另一个服务商的 profile 保留', () => {
  const other = { apiKey: 'glm-saved', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' };
  const p = settingsFromForm(baseForm, { glm: other }, DEFAULT_SETTINGS);
  assert.deepEqual(p, {
    provider: 'deepseek',
    apiKey: 'sk-1',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    temperature: 0.3,
    maxBatchChars: 4000,
    profiles: { glm: other, deepseek: { apiKey: 'sk-1', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' } },
  });
});

test('settingsFromForm：地址和模型留空时用所选服务商的默认值（选 glm 时不会回退到 deepseek 的地址）', () => {
  const p = settingsFromForm({ ...baseForm, provider: 'glm', baseUrl: '  ', model: '' }, {}, DEFAULT_SETTINGS);
  assert.equal(p.provider, 'glm');
  assert.equal(p.baseUrl, PROVIDERS.glm.baseUrl);
  assert.equal(p.model, PROVIDERS.glm.model);
  assert.deepEqual(p.profiles.glm, { apiKey: 'sk-1', baseUrl: PROVIDERS.glm.baseUrl, model: PROVIDERS.glm.model });
  const d = settingsFromForm({ ...baseForm, baseUrl: '', model: '' }, {}, DEFAULT_SETTINGS);
  assert.deepEqual([d.baseUrl, d.model], [DEFAULT_BASE_URL, DEFAULT_MODEL]);
});

test('settingsFromForm：temperature 不合法用默认值，超过服务商上限截到上限（deepseek 2，glm 1），0 保留', () => {
  const t = (provider, temperature) => settingsFromForm({ ...baseForm, provider, temperature }, {}, DEFAULT_SETTINGS).temperature;
  assert.strictEqual(t('deepseek', '0'), 0);
  assert.strictEqual(t('deepseek', ''), 0);
  assert.strictEqual(t('deepseek', '1.5'), 1.5);
  assert.strictEqual(t('deepseek', '3'), 2);
  assert.strictEqual(t('glm', '0.7'), 0.7);
  assert.strictEqual(t('glm', '1.5'), 1);
  assert.strictEqual(t('glm', '1'), 1);
  for (const bad of ['-1', 'abc', undefined, NaN]) {
    assert.strictEqual(t('deepseek', bad), DEFAULT_SETTINGS.temperature, String(bad));
    assert.strictEqual(t('glm', bad), DEFAULT_SETTINGS.temperature, String(bad));
  }
});

test('settingsFromForm：每批字数不到 200 或不是数字用默认值，小数四舍五入；不认识的服务商按 deepseek', () => {
  const m = (v) => settingsFromForm({ ...baseForm, maxBatchChars: v }, {}, DEFAULT_SETTINGS).maxBatchChars;
  assert.equal(m('199'), DEFAULT_SETTINGS.maxBatchChars);
  assert.equal(m(''), DEFAULT_SETTINGS.maxBatchChars);
  assert.equal(m('abc'), DEFAULT_SETTINGS.maxBatchChars);
  assert.equal(m('200'), 200);
  assert.equal(m('2500.6'), 2501);
  assert.equal(settingsFromForm({ ...baseForm, provider: 'nope' }, {}, DEFAULT_SETTINGS).provider, 'deepseek');
});

test('settingsFromForm 的结果经过 normalizeSettings 不变（保存后再读出来是同一份设置）', () => {
  for (const provider of PROVIDER_IDS) {
    const patch = settingsFromForm({ ...baseForm, provider }, { deepseek: { apiKey: 'd', baseUrl: 'https://d', model: 'm' } }, DEFAULT_SETTINGS);
    const saved = { ...DEFAULT_SETTINGS, ...patch };
    assert.deepEqual(normalizeSettings(saved, DEFAULT_SETTINGS), saved, provider);
  }
});

// ---------- v0.18：通义千问（阿里云百炼） ----------

test('服务商表：qwen 用百炼的兼容模式地址，默认 qwen3.8-flash，货币 ¥，候选模型里每个都有价格', () => {
  const q = PROVIDERS.qwen;
  assert.equal(q.id, 'qwen');
  assert.equal(q.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(q.model, 'qwen3.8-flash');
  assert.deepEqual(q.models, ['qwen3.8-flash', 'qwen-flash', 'qwen3.7-plus', 'qwen-plus', 'qwen-max', 'qwen4-max']);
  assert.equal(q.currency, '¥');
  assert.equal(q.defaultPrice, null);
  assert.deepEqual(Object.keys(q.prices), q.models);
  assert.equal(q.priceNote, '按官方价（输入 128K 以内一档）');
  // 模型说明里提到思考的处理、业务空间地址和 key 按地域区分
  assert.ok(q.modelNote.includes('qwen') && q.modelNote.includes('cn-beijing.maas.aliyuncs.com') && q.modelNote.includes('地域'));
  // 缓存命中价按输入价的 20% 估算
  for (const [m, p] of Object.entries(q.prices)) assert.ok(Math.abs(p.hit - p.miss * 0.2) < 1e-9, m);
});

test('resolveProvider：qwen 认识，大小写不同的不认识（和 glm 一样按 deepseek）', () => {
  assert.equal(resolveProvider('qwen'), 'qwen');
  for (const bad of ['QWEN', 'Qwen', ' qwen', 'dashscope', 'bailian']) assert.equal(resolveProvider(bad), 'deepseek', bad);
});

test('requestOptions：qwen 开头的模型关思考、json_object，没有 token 余量，temperature 上限 1.9，超时 2 分钟', () => {
  for (const model of ['qwen3.8-flash', 'qwen-flash', 'qwen3.7-plus', 'qwen-plus', 'qwen-max', 'qwen4-max', 'qwen3-235b-a22b', 'qwen']) {
    assert.deepEqual(requestOptions('qwen', model), {
      body: { enable_thinking: false, response_format: { type: 'json_object' } },
      extraMaxTokens: 0,
      maxTemperature: 1.9,
      timeoutMs: 120000,
    }, model);
  }
});

test('requestOptions：qwen 的模型名不分大小写、忽略首尾空格', () => {
  for (const model of ['Qwen3.8-Flash', 'QWEN-PLUS', '  qwen-max  ', '\tQwen4-Max\n']) {
    const o = requestOptions('qwen', model);
    assert.deepEqual(o.body, { enable_thinking: false, response_format: { type: 'json_object' } }, JSON.stringify(model));
    assert.equal(o.extraMaxTokens, 0, JSON.stringify(model));
  }
});

test('requestOptions：qwen 下不是 qwen 开头的模型（百炼上的别家模型、空模型名）什么都不传，max_tokens 多 8000，超时 3 分钟', () => {
  for (const model of ['glm-5.3', 'glm-5.2', 'deepseek-v3', 'kimi-k2', 'qwq-plus', 'my-qwen-flash', '', '  ', undefined, null]) {
    assert.deepEqual(requestOptions('qwen', model), {
      body: {},
      extraMaxTokens: 8000,
      maxTemperature: 1.9,
      timeoutMs: 180000,
    }, String(model));
    assert.ok(!('enable_thinking' in requestOptions('qwen', model).body), String(model));
  }
});

test('requestOptions：qwen 开头的模型名只在 qwen 服务商下才走千问的参数，别的服务商不受影响', () => {
  // glm 服务商下 qwen-flash 按"其他 glm 模型"处理（解析不出版本）
  assert.deepEqual(requestOptions('glm', 'qwen-flash'), { body: {}, extraMaxTokens: 8000, maxTemperature: 1, timeoutMs: 180000 });
  // 不认识的服务商按 deepseek
  assert.deepEqual(requestOptions('nope', 'qwen-flash'), requestOptions('deepseek', 'deepseek-flash'));
  assert.deepEqual(requestOptions('QWEN', 'qwen-flash'), requestOptions('deepseek', 'deepseek-flash'));
  // deepseek 和 glm 的结果没有被千问的分支改动
  assert.deepEqual(requestOptions('deepseek', 'qwen-flash').body, { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } });
  assert.deepEqual(requestOptions('glm', 'glm-5.3').body, { reasoning_effort: 'low', response_format: { type: 'json_object' } });
});

test('requestOptions：qwen 每次返回新对象，改了返回值不影响下一次', () => {
  const a = requestOptions('qwen', 'qwen-flash');
  a.body.response_format.type = 'text';
  a.body.enable_thinking = true;
  a.body.extra = 1;
  assert.deepEqual(requestOptions('qwen', 'qwen-flash').body, { enable_thinking: false, response_format: { type: 'json_object' } });
  const b = requestOptions('qwen', 'glm-5.3');
  b.body.enable_thinking = false;
  assert.deepEqual(requestOptions('qwen', 'glm-5.3').body, {});
});

test('priceOf：qwen 按模型查表，货币是 ¥，模型名不分大小写、忽略首尾空格', () => {
  assert.deepEqual(priceOf('qwen', 'qwen3.8-flash'), { miss: 0.8, hit: 0.16, out: 2.7, currency: '¥' });
  assert.deepEqual(priceOf('qwen', 'qwen-flash'), { miss: 0.15, hit: 0.03, out: 1.5, currency: '¥' });
  assert.deepEqual(priceOf('qwen', 'qwen3.7-plus'), { miss: 2, hit: 0.4, out: 8, currency: '¥' });
  assert.deepEqual(priceOf('qwen', 'qwen-plus'), { miss: 0.8, hit: 0.16, out: 2, currency: '¥' });
  assert.deepEqual(priceOf('qwen', 'qwen-max'), { miss: 2.4, hit: 0.48, out: 9.6, currency: '¥' });
  assert.deepEqual(priceOf('qwen', 'qwen4-max'), { miss: 10, hit: 2, out: 30, currency: '¥' });
  assert.deepEqual(priceOf('qwen', ' Qwen-Flash '), { miss: 0.15, hit: 0.03, out: 1.5, currency: '¥' });
});

test('priceOf：qwen 表里没有的模型返回 null，不估算；返回的是副本', () => {
  for (const model of ['qwen-turbo', 'glm-5.3', 'deepseek-v3', '', undefined, 'constructor', 'toString', '__proto__']) {
    assert.equal(priceOf('qwen', model), null, String(model));
  }
  const p = priceOf('qwen', 'qwen-flash');
  p.miss = 999;
  assert.equal(priceOf('qwen', 'qwen-flash').miss, 0.15);
  // 别的服务商查千问的模型名不会串到千问的价格表
  assert.equal(priceOf('glm', 'qwen-flash'), null);
  assert.deepEqual(priceOf('deepseek', 'qwen-flash'), { miss: 0.15, hit: 0.003, out: 0.6, currency: '$' });
});

test('normalizeUsage：百炼的 cached_tokens 换成命中数，未命中数用 prompt_tokens 减去命中数', () => {
  const raw = {
    prompt_tokens: 3000,
    completion_tokens: 400,
    total_tokens: 3400,
    prompt_tokens_details: { cached_tokens: 2048 },
    completion_tokens_details: { text_tokens: 400 },
  };
  const n = normalizeUsage(raw);
  assert.equal(n.prompt_cache_hit_tokens, 2048);
  assert.equal(n.prompt_cache_miss_tokens, 952);
  assert.equal(n.reasoning_tokens, 0);
  assert.deepEqual(n.completion_tokens_details, { text_tokens: 400 });
  // 没命中（输入不足 1024 token 时）：cached_tokens 是 0 或没有这个字段
  assert.deepEqual(
    [normalizeUsage({ prompt_tokens: 500, prompt_tokens_details: { cached_tokens: 0 } }).prompt_cache_miss_tokens, normalizeUsage({ prompt_tokens: 500 }).prompt_cache_miss_tokens],
    [500, 500],
  );
});

test('normalizeSettings：qwen 是当前服务商时，顶层的 key、地址、模型是 qwen 的，另外两个服务商的 profile 保留；缺地址和模型时用 qwen 的默认值', () => {
  const stored = {
    provider: 'qwen',
    apiKey: 'qwen-key',
    profiles: {
      deepseek: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
      glm: { apiKey: 'glm-key', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' },
    },
  };
  const s = normalizeSettings(stored, DEFAULT_SETTINGS);
  assert.equal(s.provider, 'qwen');
  assert.deepEqual([s.apiKey, s.baseUrl, s.model], ['qwen-key', PROVIDERS.qwen.baseUrl, PROVIDERS.qwen.model]);
  assert.deepEqual(s.profiles, {
    ...stored.profiles,
    qwen: { apiKey: 'qwen-key', baseUrl: PROVIDERS.qwen.baseUrl, model: PROVIDERS.qwen.model },
  });
  // 用业务空间地址时原样保留
  const ws = normalizeSettings({ provider: 'qwen', apiKey: 'k', baseUrl: 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' }, DEFAULT_SETTINGS);
  assert.equal(ws.baseUrl, 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
  assert.deepEqual(ws.profiles.qwen, { apiKey: 'k', baseUrl: ws.baseUrl, model: 'qwen-plus' });
  assert.deepEqual(normalizeSettings(s, DEFAULT_SETTINGS), s);
});

test('switchProvider：在 deepseek、glm、qwen 之间来回切换，三个服务商各自的 key、地址、模型都不丢', () => {
  const ws = 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  // deepseek 填好 key，切到 glm 填 key，再切到 qwen（没设置过：默认地址、默认模型、空 key）
  let r = switchProvider({ profiles: {}, from: 'deepseek', to: 'glm', form: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' } });
  r = switchProvider({ profiles: r.profiles, from: 'glm', to: 'qwen', form: { apiKey: 'glm-k', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' } });
  assert.deepEqual(r.form, { apiKey: '', baseUrl: PROVIDERS.qwen.baseUrl, model: PROVIDERS.qwen.model });
  // 在 qwen 的表单里填 key、改成业务空间地址和别的模型，切回 deepseek
  r = switchProvider({ profiles: r.profiles, from: 'qwen', to: 'deepseek', form: { apiKey: ' qwen-k ', baseUrl: ws, model: 'qwen-plus' } });
  assert.deepEqual(r.form, { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' });
  assert.deepEqual(r.profiles, {
    deepseek: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' },
    glm: { apiKey: 'glm-k', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' },
    qwen: { apiKey: 'qwen-k', baseUrl: ws, model: 'qwen-plus' },
  });
  // 直接从 deepseek 切到 qwen，拿回刚才记下的值；再切到 glm，glm 的 key 还在
  r = switchProvider({ profiles: r.profiles, from: 'deepseek', to: 'qwen', form: r.form });
  assert.deepEqual(r.form, { apiKey: 'qwen-k', baseUrl: ws, model: 'qwen-plus' });
  r = switchProvider({ profiles: r.profiles, from: 'qwen', to: 'glm', form: r.form });
  assert.deepEqual(r.form, { apiKey: 'glm-k', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' });
  assert.deepEqual(Object.keys(r.profiles).sort(), ['deepseek', 'glm', 'qwen']);
});

test('settingsFromForm：选 qwen 时地址和模型留空用 qwen 的默认值，temperature 截到 1.9，其他两个服务商的 profile 保留', () => {
  const others = {
    deepseek: { apiKey: 'sk-d', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
    glm: { apiKey: 'glm-k', baseUrl: PROVIDERS.glm.baseUrl, model: 'glm-5.2' },
  };
  const p = settingsFromForm({ ...baseForm, provider: 'qwen', baseUrl: ' ', model: '', temperature: '2' }, others, DEFAULT_SETTINGS);
  assert.equal(p.provider, 'qwen');
  assert.deepEqual([p.apiKey, p.baseUrl, p.model], ['sk-1', PROVIDERS.qwen.baseUrl, PROVIDERS.qwen.model]);
  assert.strictEqual(p.temperature, 1.9);
  assert.deepEqual(p.profiles, { ...others, qwen: { apiKey: 'sk-1', baseUrl: PROVIDERS.qwen.baseUrl, model: PROVIDERS.qwen.model } });
  const t = (temperature, model = 'qwen-flash') => settingsFromForm({ ...baseForm, provider: 'qwen', model, temperature }, {}, DEFAULT_SETTINGS).temperature;
  assert.strictEqual(t('0'), 0);
  assert.strictEqual(t('1.9'), 1.9);
  assert.strictEqual(t('1.5'), 1.5);
  assert.strictEqual(t('2'), 1.9);
  assert.strictEqual(t('3', 'glm-5.3'), 1.9);
  assert.strictEqual(t('-1'), DEFAULT_SETTINGS.temperature);
  assert.strictEqual(t('abc'), DEFAULT_SETTINGS.temperature);
});

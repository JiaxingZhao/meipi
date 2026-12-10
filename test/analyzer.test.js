import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer, planBatches, splitBatch, selectCandidates, emptySession, keySentences, summarizeResults } from '../src/lib/analyzer.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, SUPPLEMENT_NOTE, MERGE_PROMPT, KNOWN_TERMS_HEAD, BATCH_TAIL } from '../src/lib/prompt.js';
import { ApiError } from '../src/lib/deepseek.js';
import { sessionKey, resultKey, termsKey } from '../src/lib/config.js';

const BOOK = 'book1';
const CH = 'Section1.xhtml';
const SKEY = sessionKey(BOOK, CH);
const RKEY = resultKey(BOOK, CH);
const TKEY = termsKey(BOOK);

// 构造段落。start 取 index * 100 + base，文字固定 10 个字，方便用 maxBatchChars 控制每批段数。
function para(i, extra = {}) {
  const start = extra.start ?? i * 100;
  return {
    id: 'p' + start,
    chapterId: CH,
    start,
    end: start + 30,
    text: `第${String(i).padStart(2, '0')}段的文字内容。`.padEnd(10, '。').slice(0, 10),
    kind: 'text',
    pageIds: ['x'],
    signals: [],
    partialStart: false,
    partialEnd: false,
    ...extra,
  };
}
function heading(i, text = '标题') {
  const start = i * 100 + 50;
  return { ...para(i, { start, kind: 'heading' }), id: 'p' + start, text };
}
function paras(n, from = 0) {
  return Array.from({ length: n }, (_, k) => para(from + k));
}
// 给段落加上 n 个单元。每个单元 8 个字（"第1句话的文字。"），offset 间隔 9。
function withUnits(p, n = 3) {
  const units = Array.from({ length: n }, (_, k) => ({
    start: p.start + k * 9,
    end: p.start + k * 9 + 9,
    text: `第${k + 1}句话的文字。`,
  }));
  return { ...p, units };
}

// mock storage：存取时都做深拷贝，模拟 chrome.storage.local 的序列化行为。
function mockStorage() {
  const map = new Map();
  return {
    map,
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

// 内容故意带上奇怪的空白，这样任何"parse 后再 stringify"的做法都会让 assistant 内容发生变化。
function validContent(ids, { omit = [], label = 'evidence', keys = {} } = {}) {
  const obj = {
    paragraphs: ids
      .filter((id) => !omit.includes(id))
      .map((id) => ({
        id,
        label,
        skippable: false,
        summary: '概括' + id,
        reason: '',
        ...(Object.hasOwn(keys, id) ? { key: keys[id] } : {}),
      })),
    keyPoints: [{ point: '要点 ' + ids[0], ids: [ids[0]] }],
    terms: [],
  };
  return '  \n' + JSON.stringify(obj, null, 2).replace(/":/g, '" :') + '\n\n';
}

// mock client：记录每次调用（messages 做深拷贝，之后即使被修改也不会影响记录）。
// handler({ idx, ids, messages }) 可以返回 { content, finishReason, usage }，或抛异常。
function makeClient(handler) {
  const calls = [];
  const raws = [];
  const client = async (req) => {
    const idx = calls.length;
    const messages = structuredClone(req.messages);
    const last = messages[messages.length - 1].content;
    const ids = [...last.matchAll(/^\[(p\d+)\]/gm)].map((m) => m[1]);
    calls.push({ messages, ids, last, maxTokens: req.maxTokens });
    const out = (handler ? await handler({ idx, ids, messages, last }) : undefined) || {};
    const content = out.content ?? validContent(ids);
    raws.push(content);
    return {
      content,
      finishReason: out.finishReason ?? 'stop',
      usage: out.usage ?? {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 60,
        prompt_cache_miss_tokens: 40,
      },
      ms: 7,
    };
  };
  client.calls = calls;
  client.raws = raws;
  return client;
}

function setup({ handler, maxBatchChars = 4000, storage = mockStorage(), clientObj } = {}) {
  const client = clientObj || makeClient(handler);
  const settings = { maxBatchChars };
  const analyzer = createAnalyzer({
    bookKey: BOOK,
    bookTitle: '示例之书',
    client,
    storage,
    now: () => 1700000000000,
    getSettings: () => settings,
  });
  return { analyzer, client, storage, settings };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

async function until(cond) {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), '等待条件超时');
}

test('多轮对话：messages 只追加不修改，assistant 存原始字符串', async () => {
  // 每批 2 段（20 字），6 段共 3 批
  const { analyzer, client, storage } = setup({ maxBatchChars: 20 });
  const list = paras(6);
  await analyzer.analyzePending(CH, list);

  const { calls, raws } = client;
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.ids), [['p0', 'p100'], ['p200', 'p300'], ['p400', 'p500']]);

  // 第一次：[system, user0]
  assert.equal(calls[0].messages.length, 2);
  assert.equal(calls[0].messages[0].role, 'system');
  assert.equal(calls[0].messages[0].content, SYSTEM_PROMPT);
  // 之后每次：前一次的 messages + assistant 原始内容 + 新的 user
  for (let i = 1; i < calls.length; i++) {
    const prev = calls[i - 1].messages;
    const cur = calls[i].messages;
    assert.equal(cur.length, prev.length + 2);
    assert.deepEqual(cur.slice(0, prev.length), prev, `第 ${i + 1} 次请求的前缀必须与上一次逐字相同`);
    assert.deepEqual(cur[prev.length], { role: 'assistant', content: raws[i - 1] });
    assert.equal(cur[cur.length - 1].role, 'user');
  }
  // 原始内容带奇怪的空白，不等于 parse 后再 stringify 的结果
  assert.notEqual(raws[0], JSON.stringify(JSON.parse(raws[0])));

  const session = storage.map.get(SKEY);
  assert.equal(session.messages.length, 6);
  assert.ok(session.messages.every((m) => m.role !== 'system'));
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'],
  );
  assert.equal(session.messages[1].content, raws[0]);
  assert.equal(session.messages[3].content, raws[1]);
  assert.equal(session.messages[5].content, raws[2]);
  assert.equal(calls[0].maxTokens, 6000);
});

test('首轮消息带书名和章节，后续轮不带', async () => {
  const { analyzer, client } = setup({ maxBatchChars: 20 });
  await analyzer.analyzePending(CH, paras(4));
  assert.ok(client.calls[0].last.startsWith('书名：示例之书\n章节：' + CH + '\n\n[p0]'));
  assert.ok(!client.calls[1].last.includes('书名'));
});

test('content 为空时用同样的 messages 重试一次', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ idx }) => (idx === 0 ? { content: '   \n  ' } : undefined),
  });
  await analyzer.analyzePending(CH, paras(2));
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls[1].messages, client.calls[0].messages);
  const session = storage.map.get(SKEY);
  assert.deepEqual(Object.keys(session.results), ['p0', 'p100']);
  assert.equal(session.messages.length, 2); // 空内容那一轮不进入历史
  assert.equal(session.messages[1].content, client.raws[1]);
  assert.equal(session.usage.requests, 2);
  assert.equal(session.usage.promptHit, 120);
});

test('content 连续为空：记失败、不追加历史，失败 2 次后不再尝试', async () => {
  const { analyzer, client, storage } = setup({ handler: () => ({ content: '  ' }) });
  const list = paras(2);

  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 2); // 同一批最多请求两次
  let session = storage.map.get(SKEY);
  assert.deepEqual(session.failures, { p0: 1, p100: 1 });
  assert.equal(session.messages.length, 0);
  assert.deepEqual(session.results, {});
  assert.equal(session.batches.at(-1).ok, false);

  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 4);
  session = storage.map.get(SKEY);
  assert.deepEqual(session.failures, { p0: 2, p100: 2 });

  await analyzer.analyzePending(CH, list); // 失败次数已到上限
  assert.equal(client.calls.length, 4);
});

test('finish_reason 为 length：拆成两半分别处理，被截断的那一轮不进历史', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ idx }) => (idx === 0 ? { content: '{"paragraphs":[{"id":"p0"', finishReason: 'length' } : undefined),
  });
  const list = [heading(0, '第一节'), para(0), para(1), heading(2, '第二节'), para(2), para(3)];
  await analyzer.analyzePending(CH, list);

  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls[0].ids, ['p0', 'p100', 'p200', 'p300']);
  assert.deepEqual(client.calls[1].ids, ['p0', 'p100']);
  assert.deepEqual(client.calls[2].ids, ['p200', 'p300']);
  // 标题跟着自己后面的段落走
  assert.ok(client.calls[1].last.includes('## 第一节'));
  assert.ok(!client.calls[1].last.includes('## 第二节'));
  assert.ok(client.calls[2].last.includes('## 第二节'));
  assert.ok(!client.calls[2].last.includes('## 第一节'));
  // 第二半的请求前缀包含第一半的这一轮，而不包含被截断的那一轮
  assert.equal(client.calls[2].messages.length, 4);
  assert.equal(client.calls[2].messages[2].content, client.raws[1]);

  const session = storage.map.get(SKEY);
  assert.equal(session.messages.length, 4);
  assert.deepEqual(Object.keys(session.results).sort(), ['p0', 'p100', 'p200', 'p300'].sort());
  assert.equal(session.batches.some((b) => !b.ok && b.error.includes('length')), true);
});

test('finish_reason 为 length 且只剩一段：直接记失败', async () => {
  const { analyzer, client, storage } = setup({ handler: () => ({ content: '{"par', finishReason: 'length' }) });
  await analyzer.analyzePending(CH, [para(0)]);
  assert.equal(client.calls.length, 1);
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.failures, { p0: 1 });
  assert.equal(session.messages.length, 0);
});

test('缺失的 id 下次会再分析，失败 2 次后不再尝试', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({ content: validContent(ids, { omit: ['p100'] }) }),
  });
  const list = paras(3);

  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 1);
  let session = storage.map.get(SKEY);
  assert.deepEqual(Object.keys(session.results).sort(), ['p0', 'p200']);
  assert.deepEqual(session.failures, { p100: 1 });
  assert.equal(session.messages.length, 2); // 有有效结果，这一轮计入历史

  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls[1].ids, ['p100']); // 只重试缺失的那一段
  session = storage.map.get(SKEY);
  assert.deepEqual(session.failures, { p100: 2 });
  assert.equal(session.messages.length, 2); // 这一轮没有任何有效结果，不追加

  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 2);
});

test('跑完一批后 result key 立即写入，不必等整个流程结束', async () => {
  const gate = deferred();
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: async ({ idx }) => {
      if (idx === 1) await gate.promise;
    },
  });
  const running = analyzer.analyzePending(CH, paras(4));
  await until(() => client.calls.length === 2); // 第二批已发出，正在等待

  const mid = storage.map.get(RKEY);
  assert.deepEqual(Object.keys(mid), ['p0', 'p100']);
  assert.deepEqual(mid.p0, { start: 0, end: 30, label: 'evidence', skippable: false, batch: 1, spans: [] }); // 只含高亮需要的字段
  assert.equal(storage.map.get(SKEY).messages.length, 2);
  assert.equal(analyzer.isRunning(CH), true);
  assert.deepEqual([...analyzer.getInflight(CH)], ['p200', 'p300']);

  gate.resolve();
  const summary = await running;
  assert.equal(summary.error, null);
  assert.deepEqual(Object.keys(storage.map.get(RKEY)), ['p0', 'p100', 'p200', 'p300']);
  assert.equal(analyzer.isRunning(CH), false);
  assert.equal(analyzer.getInflight(CH).size, 0);
});

test('补充轮：位置在已分析内容之前的段落单独成批，并带说明', async () => {
  const { analyzer, client, storage } = setup();
  // 先分析靠后的三段
  const later = [para(0, { start: 1000 }), para(1, { start: 1100 }), para(2, { start: 1200 })];
  await analyzer.analyzePending(CH, later);
  assert.equal(client.calls.length, 1);
  assert.ok(client.calls[0].last.includes('书名：'));
  assert.ok(!client.calls[0].last.includes(SUPPLEMENT_NOTE));

  // 用户往回翻，前面多出两段；后面又多出一段
  const earlier = [para(0, { start: 100 }), para(1, { start: 200 })];
  const newer = [para(9, { start: 2000 })];
  await analyzer.analyzePending(CH, [...earlier, ...later, ...newer]);

  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls[1].ids, ['p100', 'p200']);
  assert.ok(client.calls[1].last.startsWith(SUPPLEMENT_NOTE)); // 不是首轮，所以没有书名，直接是说明
  assert.deepEqual(client.calls[2].ids, ['p2000']);
  assert.ok(!client.calls[2].last.includes(SUPPLEMENT_NOTE)); // 与补充段落不混批
  assert.ok(Object.keys(storage.map.get(RKEY)).includes('p100'));
});

test('运行中再次调用只追加一次运行', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx }) => {
      if (idx === 0) await gate.promise;
    },
  });
  const all = paras(4);
  const first = analyzer.analyzePending(CH, all.slice(0, 2));
  await until(() => client.calls.length === 1);

  // 流程运行中被调用三次：只会设置 rerun 标记，用最新的段落再跑一次
  const second = analyzer.analyzePending(CH, all.slice(0, 3));
  const third = analyzer.analyzePending(CH, all.slice(0, 3));
  const fourth = analyzer.analyzePending(CH, all);
  assert.equal(client.calls.length, 1);

  gate.resolve();
  const results = await Promise.all([first, second, third, fourth]);
  assert.equal(client.calls.length, 2); // 总共两次运行，不是四次
  assert.deepEqual(client.calls[1].ids, ['p200', 'p300']); // rerun 用的是最后一次传入的段落
  assert.ok(results.every((r) => r.runs === 2 && r.error === null));
  assert.equal(analyzer.isRunning(CH), false);
});

test('运行中没有新段落时，rerun 不会产生多余请求', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx }) => {
      if (idx === 0) await gate.promise;
    },
  });
  const list = paras(2);
  const first = analyzer.analyzePending(CH, list);
  await until(() => client.calls.length === 1);
  const second = analyzer.analyzePending(CH, list);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(client.calls.length, 1);
});

test('接口错误：中止本次流程，不计入段落失败次数，也不再 rerun', async () => {
  const gate = deferred();
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: async ({ idx }) => {
      if (idx === 0) {
        await gate.promise;
        throw new ApiError(401, 'Authentication Fails');
      }
    },
  });
  const first = analyzer.analyzePending(CH, paras(6)); // 会分成 3 批
  await until(() => client.calls.length === 1);
  const second = analyzer.analyzePending(CH, paras(6));
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(client.calls.length, 1); // 后面的批次和 rerun 都没有发出
  assert.equal(a.error, '401 Authentication Fails');
  assert.equal(b.error, a.error);
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.failures, {});
  assert.deepEqual(session.messages, []);
  assert.equal(session.batches.at(-1).ok, false);
  assert.ok(session.batches.at(-1).error.includes('Authentication Fails'));
  assert.equal(analyzer.isRunning(CH), false);

  // 修好 key 之后，同样的段落可以正常分析
  const fixed = setup({ storage, maxBatchChars: 20 });
  await fixed.analyzer.analyzePending(CH, paras(6));
  assert.equal(Object.keys(storage.map.get(RKEY)).length, 6);
});

test('选段落：只选没有结果、失败不到 2 次、不是半截开头的正文段落', async () => {
  const session = emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' });
  session.results.p100 = { start: 100, end: 130, label: 'core', skippable: false, summary: '', reason: '' };
  session.failures.p200 = 1;
  session.failures.p300 = 2;
  const list = [
    para(0), // 入选
    para(1), // 已有结果
    para(2), // 失败 1 次，入选
    para(3), // 失败 2 次
    para(4, { partialStart: true }), // 半截开头
    para(5, { partialEnd: true }), // 半截结尾
    heading(6),
    para(7),
  ];
  assert.deepEqual(selectCandidates(session, list).map((p) => p.id), ['p0', 'p200', 'p700']);
  assert.deepEqual(selectCandidates(session, list, { includeTrailing: true }).map((p) => p.id), [
    'p0',
    'p200',
    'p500',
    'p700',
  ]);

  // 通过 analyzer 验证标题不会作为有 id 的段落被发送
  const { analyzer, client } = setup();
  await analyzer.analyzePending(CH, list);
  assert.deepEqual(client.calls[0].ids, ['p0', 'p100', 'p200', 'p300', 'p700']);
  assert.ok(client.calls[0].last.includes('## 标题'));
});

test('includeTrailing 为 true 时最后一段也会分析', async () => {
  const { analyzer, client } = setup();
  const list = [para(0), para(1, { partialEnd: true })];
  await analyzer.analyzePending(CH, list);
  assert.deepEqual(client.calls[0].ids, ['p0']);
  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.deepEqual(client.calls[1].ids, ['p100']);
});

test('分批：字数上限、段数上限，标题不计数但跟随批次', () => {
  const list = paras(70);
  const ids = new Set(list.map((p) => p.id));
  const batches = planBatches(list, ids, { maxChars: 100000, maxParagraphs: 30 });
  assert.deepEqual(batches.map((b) => b.length), [30, 30, 10]);

  const withHeadings = [heading(0), para(0), para(1), heading(2), para(2), para(3)];
  const wh = planBatches(withHeadings, new Set(['p0', 'p100', 'p200', 'p300']), { maxChars: 20, maxParagraphs: 30 });
  assert.equal(wh.length, 2);
  assert.deepEqual(wh[0].map((p) => p.id), ['p50', 'p0', 'p100']);
  assert.deepEqual(wh[1].map((p) => p.id), ['p250', 'p200', 'p300']);

  // 单段超过上限时自己成一批
  const big = [para(0, { text: '长'.repeat(50) }), para(1)];
  const bb = planBatches(big, new Set(['p0', 'p100']), { maxChars: 20, maxParagraphs: 30 });
  assert.deepEqual(bb.map((b) => b.length), [1, 1]);

  // 标题后面的段落不入选时，标题不会被带到别的批次里
  const skip = [heading(0), para(0), para(1)];
  const sb = planBatches(skip, new Set(['p100']), { maxChars: 100, maxParagraphs: 30 });
  assert.deepEqual(sb.map((b) => b.map((p) => p.id)), [['p100']]);
});

test('拆分：每个标题跟着后面的第一个正文段落', () => {
  const items = [heading(0), para(0), para(1), heading(2), para(2)];
  const [a, b] = splitBatch(items);
  assert.deepEqual(a.map((p) => p.id), ['p50', 'p0', 'p100']);
  assert.deepEqual(b.map((p) => p.id), ['p250', 'p200']);
  assert.equal(splitBatch([heading(0), para(0)]), null);
});

test('每批日志只保留最近 50 条', async () => {
  const { analyzer, storage } = setup({ maxBatchChars: 1 }); // 每段一批
  await analyzer.analyzePending(CH, paras(60));
  const session = storage.map.get(SKEY);
  assert.equal(session.batches.length, 50);
  assert.equal(session.usage.requests, 60);
  assert.equal(session.usage.promptHit, 60 * 60);
  assert.equal(session.usage.promptMiss, 60 * 40);
  assert.equal(session.usage.completion, 60 * 20);
  const entry = session.batches.at(-1);
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'chars', 'error', 'ms', 'ok', 'paragraphs', 'usage'].sort());
  assert.equal(entry.at, 1700000000000);
});

test('keyPoints 与 terms 按批次累积并去重，文字相同的要点把 ids 并起来', async () => {
  const { analyzer, storage } = setup({
    maxBatchChars: 20,
    handler: ({ ids }) => ({
      content: JSON.stringify({
        paragraphs: ids.map((id) => ({ id, label: 'core', skippable: false, summary: 's', reason: '' })),
        keyPoints: [
          { point: '共同要点', ids: [ids[1]] },
          { point: '要点 ' + ids[0], ids: [ids[0]] },
        ],
        terms: [{ term: '术语', explain: '解释' }],
      }),
    }),
  });
  await analyzer.analyzePending(CH, paras(4));
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.keyPoints, [
    { point: '共同要点', ids: ['p100', 'p300'] },
    { point: '要点 p0', ids: ['p0'] },
    { point: '要点 p200', ids: ['p200'] },
  ]);
  // 术语不再写进 session，而是进整本书的缓存，同一个术语只记一次
  assert.deepEqual(session.terms, []);
  assert.deepEqual(storage.map.get(TKEY), { items: [{ term: '术语', explain: '解释', chapterId: CH, at: 1700000000000 }] });
});

test('要点的 ids：可以引用前面批次的段落，不认识的 id 去掉，过滤后为空时记在本批第一个段落上', async () => {
  const { analyzer, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids }) => ({
      content: JSON.stringify({
        paragraphs: ids.map((id) => ({ id, label: 'core', skippable: false, summary: 's', reason: '' })),
        keyPoints:
          idx === 0
            ? [{ point: '第一批', ids: ['p0', 'p9999'] }]
            : [
                { point: '引用前面', ids: ['p100', 'p200'] }, // p100 在前一批，p200 在本批
                { point: '全是错的 id', ids: ['p8888'] },
                '旧格式的字符串',
                { point: '没有 ids' },
              ],
        terms: [],
      }),
    }),
  });
  await analyzer.analyzePending(CH, paras(4));
  assert.deepEqual(storage.map.get(SKEY).keyPoints, [
    { point: '第一批', ids: ['p0'] },
    { point: '引用前面', ids: ['p100', 'p200'] },
    { point: '全是错的 id', ids: ['p200'] },
    { point: '旧格式的字符串', ids: ['p200'] },
    { point: '没有 ids', ids: ['p200'] },
  ]);
});

test('新的 analyzer 实例从存储恢复会话，已分析的段落不会重复分析', async () => {
  const storage = mockStorage();
  const first = setup({ storage });
  await first.analyzer.analyzePending(CH, paras(3));
  assert.equal(first.client.calls.length, 1);

  const second = setup({ storage });
  await second.analyzer.analyzePending(CH, [...paras(3), para(3)]);
  assert.equal(second.client.calls.length, 1);
  assert.deepEqual(second.client.calls[0].ids, ['p300']);
  // 恢复的历史作为前缀：system + 上次的 user/assistant + 新 user
  assert.equal(second.client.calls[0].messages.length, 4);
  assert.equal(second.client.calls[0].messages[2].content, first.client.raws[0]);
});

test('已分析段落的 end 随后续加载变长时同步到 result key', async () => {
  const { analyzer, storage } = setup();
  await analyzer.analyzePending(CH, [para(0), para(1, { partialEnd: true })], { includeTrailing: true });
  assert.equal(storage.map.get(RKEY).p100.end, 130);
  await analyzer.analyzePending(CH, [para(0), para(1, { end: 190 })]);
  assert.equal(storage.map.get(RKEY).p100.end, 190);
  assert.equal(storage.map.get(SKEY).results.p100.end, 190);
});

test('清除本章缓存：删除 session 和 result，之后从头分析', async () => {
  const { analyzer, client, storage } = setup();
  await analyzer.analyzePending(CH, paras(2));
  assert.ok(storage.map.has(SKEY) && storage.map.has(RKEY));
  await analyzer.clearChapter(CH);
  assert.ok(!storage.map.has(SKEY) && !storage.map.has(RKEY));
  assert.equal(analyzer.peek(CH), null);
  await analyzer.analyzePending(CH, paras(2));
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[1].last.includes('书名：')); // 又是首轮
});

test('清除本章缓存时正在运行的流程不会把数据写回', async () => {
  const gate = deferred();
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: async ({ idx }) => {
      if (idx === 0) await gate.promise;
    },
  });
  const running = analyzer.analyzePending(CH, paras(4));
  await until(() => client.calls.length === 1);
  await analyzer.clearChapter(CH);
  gate.resolve();
  await running;
  assert.equal(client.calls.length, 1);
  assert.ok(!storage.map.has(SKEY) && !storage.map.has(RKEY));
});

test('生成清单：先分析完剩余段落（含最后一段），再发清单请求，且不追加进历史', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ last }) => {
      if (last.includes('要点清单')) {
        return {
          content: JSON.stringify({
            overview: '本章概要',
            checklist: [{ point: '要点甲', paragraphIds: ['p0', 'p100', 'p9999'] }],
          }),
        };
      }
    },
  });
  const list = [para(0), para(1, { partialEnd: true })];
  const r = await analyzer.generateChecklist(CH, list);
  assert.deepEqual(r, { ok: true, error: null });

  assert.equal(client.calls.length, 2);
  // 先分析，且 includeTrailing 生效：半截结尾的 p100 也在第一次请求里
  assert.deepEqual(client.calls[0].ids, ['p0', 'p100']);

  const checklistCall = client.calls[1];
  const analysisCall = client.calls[0];
  // 清单请求的前缀 = 分析请求的 messages + assistant 原始内容
  assert.deepEqual(checklistCall.messages.slice(0, analysisCall.messages.length), analysisCall.messages);
  assert.deepEqual(checklistCall.messages[analysisCall.messages.length], { role: 'assistant', content: client.raws[0] });
  assert.equal(checklistCall.messages.length, analysisCall.messages.length + 2);

  const session = storage.map.get(SKEY);
  assert.equal(session.messages.length, 2); // 清单这一轮不进历史
  assert.deepEqual(session.checklist.checklist, [{ point: '要点甲', paragraphIds: ['p0', 'p100'] }]);
  assert.equal(session.checklist.overview, '本章概要');
  assert.equal(session.usage.requests, 2);
  assert.equal(session.batches.at(-1).kind, 'checklist');
});

test('生成清单会等正在运行的分析流程结束，不会与它并发', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx, last }) => {
      if (idx === 0) await gate.promise;
      if (last.includes('要点清单')) return { content: JSON.stringify({ overview: 'o', checklist: [{ point: 'p', paragraphIds: [] }] }) };
    },
  });
  const list = paras(2);
  const running = analyzer.analyzePending(CH, list);
  await until(() => client.calls.length === 1);
  const checklist = analyzer.generateChecklist(CH, list);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(client.calls.length, 1); // 清单请求还没发
  gate.resolve();
  await running;
  const r = await checklist;
  assert.equal(r.ok, true);
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[1].last.includes('要点清单'));
});

test('生成清单失败：返回错误，不改变 session.messages', async () => {
  const { analyzer, storage } = setup({
    handler: ({ last }) => (last.includes('要点清单') ? { content: 'not json' } : undefined),
  });
  const r = await analyzer.generateChecklist(CH, paras(2));
  assert.equal(r.ok, false);
  const session = storage.map.get(SKEY);
  assert.equal(session.checklist, null);
  assert.equal(session.messages.length, 2);
  assert.equal(session.batches.at(-1).ok, false);
});

test('结果带 batch、marks、spans（带类型和重要度的四元组）、chars、keyChars，result key 只带 start、end、label、skippable、batch、spans', async () => {
  const list = [withUnits(para(0), 3), withUnits(para(1), 3), withUnits(para(2), 2)];
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({
      content: validContent(ids, {
        keys: {
          // p0：类型的顺序和编号的顺序交错，结果要按编号排；minor 决定 1 级，模型多给的 top 被忽略，所以没有 3 级
          p0: { claim: [3], method: [1], fact: [2], top: [3], minor: [1] },
          // p100：旧格式的数组，当成 claim，里面有越界和重复的编号
          p100: [2, 2, 9, 0],
          // p200 不划线
          p200: { claim: [], method: [], fact: [] },
        },
      }),
    }),
  });
  await analyzer.analyzePending(CH, list);

  // 请求里的段落行带句子编号
  assert.ok(client.calls[0].last.includes('[p0] {1}第1句话的文字。{2}第2句话的文字。{3}第3句话的文字。\n'));
  assert.ok(client.calls[0].last.includes('[p200] {1}第1句话的文字。{2}第2句话的文字。\n'));

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p0, {
    start: 0,
    end: 30,
    label: 'evidence',
    skippable: false,
    summary: '概括p0',
    reason: '',
    batch: 1,
    marks: [
      { n: 1, type: 'method', level: 1 },
      { n: 2, type: 'fact', level: 2 },
      { n: 3, type: 'claim', level: 2 },
    ],
    spans: [
      [0, 9, 'method', 1],
      [9, 18, 'fact', 2],
      [18, 27, 'claim', 2],
    ],
    chars: 10, // 整段正文的字数
    keyChars: 24, // 三句各 8 个字
  });
  assert.deepEqual(session.results.p100, {
    start: 100,
    end: 130,
    label: 'evidence',
    skippable: false,
    summary: '概括p100',
    reason: '',
    batch: 1,
    marks: [{ n: 2, type: 'claim', level: 2 }],
    spans: [[109, 118, 'claim', 2]],
    chars: 10,
    keyChars: 8,
  });
  assert.deepEqual(session.results.p200.marks, []);
  assert.deepEqual(session.results.p200.spans, []);
  assert.equal(session.results.p200.keyChars, 0);
  assert.equal(session.results.p200.chars, 10);
  assert.ok(!Object.hasOwn(session.results.p0, 'key'), '结果里不再有旧的 key 字段');

  const compact = storage.map.get(RKEY);
  assert.deepEqual(compact.p0, {
    start: 0,
    end: 30,
    label: 'evidence',
    skippable: false,
    batch: 1,
    spans: [
      [0, 9, 'method', 1],
      [9, 18, 'fact', 2],
      [18, 27, 'claim', 2],
    ],
  });
  assert.deepEqual(compact.p100.spans, [[109, 118, 'claim', 2]]);
  assert.deepEqual(compact.p200.spans, []);
  for (const r of Object.values(compact)) {
    assert.deepEqual(Object.keys(r).sort(), ['batch', 'end', 'label', 'skippable', 'spans', 'start']);
  }
});

test('batch：同一次成功请求写入的段落 batch 相同，不同请求依次加一，session.batchSeq 记着最后一个', async () => {
  const { analyzer, client, storage } = setup({ maxBatchChars: 20 });
  assert.equal(emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }).batchSeq, 0);
  await analyzer.analyzePending(CH, paras(4)); // 每批两段（每段 10 个字）
  assert.equal(client.calls.length, 2);
  const session = storage.map.get(SKEY);
  assert.deepEqual(
    ['p0', 'p100', 'p200', 'p300'].map((id) => session.results[id].batch),
    [1, 1, 2, 2],
  );
  assert.equal(session.batchSeq, 2);
  const compact = storage.map.get(RKEY);
  assert.deepEqual(['p0', 'p100', 'p200', 'p300'].map((id) => compact[id].batch), [1, 1, 2, 2]);

  // 之后的请求接着往下数，已有结果的 batch 不变
  await analyzer.analyzePending(CH, paras(5));
  const after = storage.map.get(SKEY);
  assert.equal(after.results.p400.batch, 3);
  assert.equal(after.results.p0.batch, 1);
  assert.equal(after.batchSeq, 3);
});

test('batch：请求被截断后拆成两半重试，两半各算一批；失败的请求不占批号', async () => {
  const { analyzer, storage } = setup({
    handler: ({ idx }) => (idx === 0 ? { content: '{"paragraphs":[{"id":"p0"', finishReason: 'length' } : undefined),
  });
  await analyzer.analyzePending(CH, paras(4));
  const session = storage.map.get(SKEY);
  assert.deepEqual(
    ['p0', 'p100', 'p200', 'p300'].map((id) => session.results[id].batch),
    [1, 1, 2, 2],
  );
  assert.equal(session.batchSeq, 2);
});

test('batch：缺失后重试的段落进入新的一批', async () => {
  const { analyzer, storage } = setup({
    handler: ({ idx, ids }) => ({ content: validContent(ids, { omit: idx === 0 ? ['p100'] : [] }) }),
  });
  await analyzer.analyzePending(CH, paras(2));
  assert.equal(storage.map.get(SKEY).results.p0.batch, 1);
  assert.ok(!Object.hasOwn(storage.map.get(SKEY).results, 'p100'));
  await analyzer.analyzePending(CH, paras(2));
  const session = storage.map.get(SKEY);
  assert.equal(session.results.p100.batch, 2);
  assert.equal(session.results.p0.batch, 1);
});

test('batch：存储里的 session 缺 batchSeq 时补 0，且不小于已有结果里最大的 batch；没有 batch 的结果在 compact 里不带这个字段', async () => {
  const storage = mockStorage();
  storage.map.set(SKEY, {
    ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' }),
    results: {
      p0: { start: 0, end: 30, label: 'evidence', skippable: false, summary: 's', reason: '' },
      p100: { start: 100, end: 130, label: 'evidence', skippable: false, summary: 's', reason: '', batch: 5, spans: [] },
    },
  });
  delete storage.map.get(SKEY).batchSeq;
  const { analyzer } = setup({ storage });
  const loaded = await analyzer.getSession(CH);
  assert.equal(loaded.batchSeq, 5);
  await analyzer.analyzePending(CH, paras(3));
  const session = storage.map.get(SKEY);
  assert.equal(session.results.p200.batch, 6);
  const compact = storage.map.get(RKEY);
  assert.ok(!Object.hasOwn(compact.p0, 'batch'));
  assert.equal(compact.p100.batch, 5);

  const empty = mockStorage();
  empty.map.set(SKEY, { ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }), batchSeq: 'abc' });
  assert.equal((await setup({ storage: empty }).analyzer.getSession(CH)).batchSeq, 0);
});

test('可跳过的段落：marks 被强制清空，spans 为空数组', async () => {
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: JSON.stringify({
        paragraphs: ids.map((id) => ({ id, label: 'filler', skippable: true, summary: 's', reason: '过渡', key: { claim: [1], method: [2] } })),
        keyPoints: [],
        terms: [],
      }),
    }),
  });
  await analyzer.analyzePending(CH, [withUnits(para(0), 3)]);
  const r = storage.map.get(SKEY).results.p0;
  assert.equal(r.skippable, true);
  assert.deepEqual([r.marks, r.spans, r.keyChars], [[], [], 0]);
  assert.equal(storage.map.get(RKEY).p0.skippable, true);
  assert.deepEqual(storage.map.get(RKEY).p0.spans, []);
});

test('没有 units 的段落：模型返回的 key 一律丢弃，marks 和 spans 为空，结果仍带 chars', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({ content: validContent(ids, { keys: { p0: { claim: [1], fact: [2] } } }) }),
  });
  await analyzer.analyzePending(CH, [para(0)]);
  assert.ok(client.calls[0].last.includes('[p0] 第00段的文字内容。\n')); // 旧格式，没有花括号编号
  const r = storage.map.get(SKEY).results.p0;
  assert.deepEqual([r.marks, r.spans, r.chars, r.keyChars], [[], [], 10, 0]);
});

test('chars 和 keyChars 按码点计数，而不是 UTF-16 单元', async () => {
  const p = {
    ...para(0),
    text: '😀😀😀😀。',
    units: [{ start: 0, end: 15, text: '😀😀😀😀。' }],
  };
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({ content: validContent(ids, { keys: { p0: [1] } }) }),
  });
  await analyzer.analyzePending(CH, [p]);
  const r = storage.map.get(SKEY).results.p0;
  assert.equal(r.chars, 5);
  assert.equal(r.keyChars, 5);
});

test('新建的 session 带当前的 promptVersion，并随 persist 写入存储', async () => {
  const { analyzer, storage } = setup();
  assert.equal(emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }).promptVersion, PROMPT_VERSION);
  await analyzer.analyzePending(CH, paras(1));
  assert.equal(storage.map.get(SKEY).promptVersion, PROMPT_VERSION);
  assert.equal(PROMPT_VERSION, 6);
});

test('promptVersion 与当前不同的旧 session 被丢弃：没有这个字段（v0.1 的旧数据）、v0.2 的版本号 2、v0.6 的版本号 4、v0.8 的版本号 5 和其他版本号都一样', async () => {
  for (const version of [undefined, 1, 2, 0, 3, 4, 5, '6', null]) {
    const storage = mockStorage();
    const old = {
      bookKey: BOOK,
      chapterId: CH,
      bookTitle: '旧书名',
      messages: [
        { role: 'user', content: '书名：旧\n\n[p0] 旧格式的段落\n请按要求输出 json。' },
        { role: 'assistant', content: '{"paragraphs":[{"id":"p0","label":"core","skippable":false,"summary":"旧","reason":""}]}' },
      ],
      results: {
        p0: { start: 0, end: 30, label: 'core', skippable: false, summary: '旧', reason: '', key: [1], spans: [[0, 9]], chars: 10, keyChars: 8 },
      },
      failures: { p100: 1 },
      keyPoints: [{ point: '旧要点', ids: ['p0'] }],
      terms: [{ term: '旧术语', explain: '旧' }],
      checklist: { overview: '旧', checklist: [], at: 1 },
      usage: { requests: 9, promptHit: 1, promptMiss: 1, completion: 1 },
      batches: [{ at: 1, ms: 1, paragraphs: 1, chars: 1, usage: {}, ok: true, error: null }],
    };
    if (version !== undefined) old.promptVersion = version;
    storage.map.set(SKEY, structuredClone(old));
    storage.map.set(RKEY, { p0: { start: 0, end: 30, label: 'core', skippable: false, spans: [[0, 9]] } });

    const { analyzer, client } = setup({ storage });
    const loaded = await analyzer.getSession(CH);
    assert.equal(loaded.promptVersion, PROMPT_VERSION, String(version));
    assert.deepEqual(loaded.messages, [], String(version));
    assert.deepEqual(loaded.results, {}, String(version));
    assert.deepEqual(loaded.failures, {}, String(version));
    assert.deepEqual(loaded.keyPoints, [], String(version));
    assert.deepEqual(loaded.terms, [], String(version));
    assert.equal(loaded.checklist, null, String(version));
    assert.equal(loaded.usage.requests, 0, String(version));
    assert.deepEqual(loaded.batches, [], String(version));
    // 旧会话和它的高亮结果在读取时一起删掉，页面上不再按旧结果画遮罩
    assert.equal(storage.map.has(SKEY), false, String(version));
    assert.equal(storage.map.has(RKEY), false, String(version));

    // 旧会话里已有结果的段落要重新分析，而且按首轮处理（没有旧的对话历史）
    await analyzer.analyzePending(CH, paras(2));
    assert.equal(client.calls.length, 1, String(version));
    assert.deepEqual(client.calls[0].ids, ['p0', 'p100'], String(version));
    assert.equal(client.calls[0].messages.length, 2, '请求里没有旧的对话历史');
    assert.ok(client.calls[0].last.startsWith('书名：示例之书\n章节：' + CH), '按首轮处理，用的是新的书名');

    const saved = storage.map.get(SKEY);
    assert.equal(saved.promptVersion, PROMPT_VERSION, String(version));
    assert.equal(saved.messages.length, 2);
    assert.deepEqual(Object.keys(saved.results), ['p0', 'p100']);
    assert.deepEqual(saved.keyPoints, [{ point: '要点 p0', ids: ['p0'] }]);
    assert.equal(saved.checklist, null);
    assert.equal(saved.usage.requests, 1);
    assert.deepEqual(Object.keys(storage.map.get(RKEY)), ['p0', 'p100']);
    assert.deepEqual(storage.map.get(RKEY).p0.spans, []);
  }
});

test('promptVersion 相同的 session 照常恢复；result 里缺 spans 的旧结果在 compact 时补成空数组', async () => {
  const storage = mockStorage();
  const kept = {
    ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' }),
    messages: [
      { role: 'user', content: '书名：示例之书\n\n[p0] 第00段的文字内容。\n请按要求输出 json。' },
      { role: 'assistant', content: validContent(['p0']) },
    ],
    results: { p0: { start: 0, end: 30, label: 'evidence', skippable: false, summary: 's', reason: '' } },
    keyPoints: [{ point: '保留的要点', ids: ['p0'] }],
  };
  storage.map.set(SKEY, structuredClone(kept));

  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, paras(2));
  assert.equal(client.calls.length, 1);
  assert.deepEqual(client.calls[0].ids, ['p100']); // p0 已有结果，不重复分析
  assert.equal(client.calls[0].messages.length, 4); // system + 旧的一轮 + 新 user
  assert.equal(client.calls[0].messages[2].content, kept.messages[1].content);
  const compact = storage.map.get(RKEY);
  assert.deepEqual(compact.p0, { start: 0, end: 30, label: 'evidence', skippable: false, spans: [] });
  assert.deepEqual(storage.map.get(SKEY).keyPoints, [
    { point: '保留的要点', ids: ['p0'] },
    { point: '要点 p100', ids: ['p100'] },
  ]);
});

test('已分析段落的 end 随后续加载变长时，只同步 end，不重算 spans 和 marks', async () => {
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({ content: validContent(ids, { keys: { p0: { fact: [1] } } }) }),
  });
  const first = withUnits(para(0, { partialEnd: true }), 2);
  await analyzer.analyzePending(CH, [first], { includeTrailing: true });
  const before = structuredClone(storage.map.get(SKEY).results.p0);
  assert.deepEqual(before.spans, [[0, 9, 'fact', 2]]);

  // 之后加载了更多页：同一个段落变长，单元也变多了
  const longer = { ...withUnits(para(0), 4), end: 60 };
  await analyzer.analyzePending(CH, [longer]);
  const after = storage.map.get(SKEY).results.p0;
  assert.equal(after.end, 60);
  assert.deepEqual({ ...after, end: before.end }, before);
  assert.deepEqual(storage.map.get(RKEY).p0.spans, [[0, 9, 'fact', 2]]);
});

test('keySentences：按 spans 取划线句，返回 { type, level, text }，type 取自 span 的第三项，level 取自第四项', () => {
  const p = withUnits(para(0), 4);
  const base = { label: 'evidence', skippable: false };
  // 类型不按编号排列，返回顺序跟 spans 的顺序
  assert.deepEqual(
    keySentences(p, {
      ...base,
      marks: [{ n: 1, type: 'method', level: 1 }, { n: 2, type: 'claim', level: 3 }, { n: 4, type: 'fact', level: 2 }],
      spans: [[0, 9, 'method', 1], [9, 18, 'claim', 3], [27, 36, 'fact', 2]],
    }),
    [
      { type: 'method', level: 1, text: '第1句话的文字。' },
      { type: 'claim', level: 3, text: '第2句话的文字。' },
      { type: 'fact', level: 2, text: '第4句话的文字。' },
    ],
  );
});

test('keySentences：span 缺少 type 或 type 未知时当 claim', () => {
  const p = withUnits(para(0), 4);
  const base = { label: 'evidence', skippable: false, marks: [{ n: 1, type: 'claim' }] };
  assert.deepEqual(
    keySentences(p, { ...base, spans: [[0, 9], [9, 18, undefined], [18, 27, 'opinion'], [27, 36, null]] }),
    [
      { type: 'claim', level: 2, text: '第1句话的文字。' },
      { type: 'claim', level: 2, text: '第2句话的文字。' },
      { type: 'claim', level: 2, text: '第3句话的文字。' },
      { type: 'claim', level: 2, text: '第4句话的文字。' },
    ],
  );
});

test('keySentences：span 缺少 level 或 level 不是 1、2、3 时当 2 级', () => {
  const p = withUnits(para(0), 6);
  const base = { label: 'evidence', skippable: false, marks: [{ n: 1, type: 'claim', level: 2 }] };
  const levels = (spans) => keySentences(p, { ...base, spans }).map((k) => k.level);
  assert.deepEqual(levels([[0, 9, 'claim'], [9, 18, 'claim', undefined], [18, 27, 'claim', 4], [27, 36, 'claim', '3'], [36, 45, 'claim', 0], [45, 54, 'claim', null]]), [2, 2, 2, 2, 2, 2]);
  assert.deepEqual(levels([[0, 9, 'claim', 1], [9, 18, 'claim', 2], [18, 27, 'claim', 3]]), [1, 2, 3]);
});

test('keySentences：marks 为空、缺失，或没有 spans 时返回空数组', () => {
  const p = withUnits(para(0), 4);
  const base = { label: 'evidence', skippable: false };
  assert.deepEqual(keySentences(p, { ...base, marks: [], spans: [] }), []);
  assert.deepEqual(keySentences(p, { ...base, marks: [], spans: [[0, 9, 'claim']] }), []); // 判断条件是 marks
  assert.deepEqual(keySentences(p, { ...base, spans: [[0, 9, 'claim']] }), []); // 没有 marks 的旧结果
  assert.deepEqual(keySentences(p, { ...base, key: [1], spans: [[0, 9]] }), []); // v0.2 的旧结果只有 key
  assert.deepEqual(keySentences(p, { ...base, marks: [{ n: 1, type: 'claim' }] }), []); // 没有 spans
  assert.deepEqual(keySentences(p, null), []);
  assert.deepEqual(keySentences(p, undefined), []);
  // 没有 units 的段落、畸形的 span
  const one = { marks: [{ n: 1, type: 'claim' }] };
  assert.deepEqual(keySentences(para(0), { ...base, ...one, spans: [[0, 9, 'claim']] }), []);
  assert.deepEqual(keySentences(p, { ...base, ...one, spans: ['x', [1], [NaN, 5, 'fact'], null, [400, 500, 'fact']] }), []);
});

test('keySentences：后来加载了更多页、末尾的单元变长后，按 offset 重叠仍然能找到对应的单元，类型不变', () => {
  // 分析时最后一个单元是 [18, 27)，之后同一个句子变长成 [18, 45)
  const grown = {
    ...para(0),
    units: [
      { start: 0, end: 9, text: '第1句话的文字。' },
      { start: 9, end: 18, text: '第2句话的文字。' },
      { start: 18, end: 45, text: '第3句话的文字，后来才加载出来的后半句。' },
    ],
  };
  const r = { label: 'core', skippable: false, marks: [{ n: 3, type: 'method' }], spans: [[18, 27, 'method']] };
  assert.deepEqual(keySentences(grown, r), [{ type: 'method', level: 2, text: '第3句话的文字，后来才加载出来的后半句。' }]);
  // 相邻的单元只是首尾相接，不算重叠
  assert.deepEqual(
    keySentences(grown, { ...r, marks: [{ n: 2, type: 'fact' }], spans: [[9, 18, 'fact']] }),
    [{ type: 'fact', level: 2, text: '第2句话的文字。' }],
  );
});

test('summarizeResults：已分析段数、各类段数、各类划线句数、可跳过段数、划线占比', () => {
  const results = {
    p0: { label: 'core', skippable: false, chars: 100, keyChars: 30, spans: [[0, 9, 'claim'], [9, 18, 'method'], [18, 27, 'fact']] },
    p1: { label: 'evidence', skippable: false, chars: 100, keyChars: 10, spans: [[0, 9, 'fact'], [9, 18, 'fact']] },
    p2: { label: 'evidence', skippable: true, chars: 50, keyChars: 0, spans: [] },
    p3: { label: 'filler', skippable: true, chars: 50, keyChars: 0 },
    p4: { label: 'repeat', skippable: true }, // 旧结果，没有 chars，不计入占比
    p5: { label: 'example', skippable: false, chars: 100, keyChars: 10, spans: [[0, 9, 'method']] },
    p6: null,
  };
  const r = summarizeResults(results);
  assert.equal(r.analyzed, 6);
  assert.deepEqual(r.byLabel, { core: 1, evidence: 2, example: 1, filler: 1, repeat: 1 });
  assert.deepEqual(r.byMark, { claim: 1, method: 2, fact: 3 });
  assert.equal(r.skippable, 3);
  assert.equal(r.chars, 400);
  assert.equal(r.keyChars, 50);
  assert.equal(r.ratio, 50 / 400);
  assert.deepEqual(r.byLevel, { 1: 0, 2: 6, 3: 0 }); // 没有第四项的旧 span 都算 2 级
});

test('summarizeResults：byLevel 按 spans 的第四项统计各重要度的句数，缺失或不是 1、2、3 的算 2 级', () => {
  const r = summarizeResults({
    p0: { label: 'core', skippable: false, chars: 100, keyChars: 30, spans: [[0, 9, 'claim', 3], [9, 18, 'method', 1], [18, 27, 'fact', 2]] },
    p1: { label: 'evidence', skippable: false, chars: 100, keyChars: 20, spans: [[0, 9, 'fact', 3], [9, 18, 'fact', 7], [18, 27, 'fact'], 'x', null] },
  });
  assert.deepEqual(r.byLevel, { 1: 1, 2: 3, 3: 2 });
  assert.deepEqual(r.byMark, { claim: 1, method: 1, fact: 4 });
  // 候选划线占比仍是全部划线句的字数除以正文字数
  assert.equal(r.ratio, 50 / 200);
  assert.deepEqual(summarizeResults({}).byLevel, { 1: 0, 2: 0, 3: 0 });
});

test('summarizeResults：spans 里缺 type 或 type 未知的算 claim，畸形的 span 不计', () => {
  const r = summarizeResults({
    p0: { label: 'core', skippable: false, spans: [[0, 9], [9, 18, undefined], [18, 27, 'opinion'], [27, 36, 'fact'], 'x', null, 5] },
    p1: { label: 'core', skippable: false, spans: 'abc' }, // spans 不是数组
  });
  assert.deepEqual(r.byMark, { claim: 3, method: 0, fact: 1 });
  assert.equal(r.analyzed, 2);
});

test('summarizeResults：没有带 chars 的结果时占比为 null，空输入不报错', () => {
  const none = summarizeResults({ p0: { label: 'core', skippable: false } });
  assert.equal(none.analyzed, 1);
  assert.equal(none.chars, 0);
  assert.equal(none.ratio, null);
  assert.deepEqual(none.byMark, { claim: 0, method: 0, fact: 0 }); // 没有 spans 的旧结果
  for (const input of [{}, null, undefined]) {
    const r = summarizeResults(input);
    assert.deepEqual(
      [r.analyzed, r.skippable, r.chars, r.keyChars, r.ratio],
      [0, 0, 0, 0, null],
    );
    assert.deepEqual(r.byLabel, { core: 0, evidence: 0, example: 0, filler: 0, repeat: 0 });
    assert.deepEqual(r.byMark, { claim: 0, method: 0, fact: 0 });
  }
  // chars 为 0 的结果不会造成除零
  assert.equal(summarizeResults({ p0: { label: 'core', skippable: false, chars: 0, keyChars: 0 } }).ratio, null);
  // 未知的 label 不计入各类，但仍算已分析
  const odd = summarizeResults({ p0: { label: 'bogus', skippable: false, chars: 10, keyChars: 5 } });
  assert.equal(odd.analyzed, 1);
  assert.deepEqual(odd.byLabel, { core: 0, evidence: 0, example: 0, filler: 0, repeat: 0 });
});

// ---------- 术语缓存（整本书一份） ----------

// 一批段落，正文里带上指定的文字。
function parasWith(...texts) {
  return texts.map((text, i) => para(i, { text }));
}

function cachedTerm(term, chapterId = 'Section0.xhtml', at = 1) {
  return { term, explain: '解释' + term, chapterId, at };
}

// 返回合法批次结果的 handler，terms 由参数给出
function withTerms(terms) {
  return ({ ids }) => ({
    content: JSON.stringify({
      paragraphs: ids.map((id) => ({ id, label: 'evidence', skippable: false, summary: 's', reason: '' })),
      keyPoints: [],
      terms,
    }),
  });
}

test('knownTerms 只含出现在本批正文里的缓存术语，括号术语按括号前的部分匹配，ASCII 不区分大小写', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, {
    items: [
      cachedTerm('贝叶斯定理（Bayes theorem）'),
      cachedTerm('Gdp'),
      cachedTerm('边际效用'), // 不在正文里
    ],
  });
  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, parasWith('先讲贝叶斯定理。', '再讲 GDP 的算法。'));

  const last = client.calls[0].last;
  assert.ok(last.includes(`${KNOWN_TERMS_HEAD}贝叶斯定理（Bayes theorem）、Gdp\n${BATCH_TAIL}`), last);
  assert.ok(!last.includes('边际效用'));
  // 系统提示词仍是固定常量，名单只在 user 消息里
  assert.equal(client.calls[0].messages[0].content, SYSTEM_PROMPT);
  assert.ok(!SYSTEM_PROMPT.includes('贝叶斯'));
});

test('正文里没有缓存术语时，user 消息里没有名单行', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('边际效用')] });
  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, paras(2));
  assert.ok(!client.calls[0].last.includes(KNOWN_TERMS_HEAD));
  assert.ok(client.calls[0].last.endsWith('\n' + BATCH_TAIL));
});

test('knownTerms 最多 50 个', async () => {
  const storage = mockStorage();
  const items = Array.from({ length: 60 }, (_, i) => cachedTerm(`术语${String(i).padStart(2, '0')}`));
  storage.map.set(TKEY, { items });
  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, parasWith(items.map((t) => t.term).join('，')));
  const line = client.calls[0].last.split('\n').find((l) => l.startsWith(KNOWN_TERMS_HEAD));
  const names = line.slice(KNOWN_TERMS_HEAD.length).split('、');
  assert.equal(names.length, 50);
  assert.equal(names[0], '术语00');
});

test('一个术语整本书只解释一次：新术语写进缓存，匹配键已有的不再加，后面批次的名单里有它', async () => {
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids }) =>
      withTerms(
        idx === 0
          ? [
              { term: '新术语', explain: '新解释' },
              { term: '新术语（New term）', explain: '括号不同，匹配键相同，不再加' },
              { term: 'ABC', explain: '大写' },
              { term: 'abc', explain: '小写，匹配键相同' },
            ]
          : [{ term: '新术语', explain: '重复解释' }, { term: '第二批术语', explain: 'e' }],
      )({ ids }),
  });
  // 两批：第一批正文里没有术语，第二批正文里出现了第一批解释过的"新术语"
  await analyzer.analyzePending(CH, [...paras(2), para(2, { text: '这段用到新术语。' }), para(3)]);
  assert.equal(client.calls.length, 2);
  assert.ok(!client.calls[0].last.includes(KNOWN_TERMS_HEAD));
  assert.ok(client.calls[1].last.includes(`${KNOWN_TERMS_HEAD}新术语\n`));

  assert.deepEqual(storage.map.get(TKEY).items, [
    { term: '新术语', explain: '新解释', chapterId: CH, at: 1700000000000 },
    { term: 'ABC', explain: '大写', chapterId: CH, at: 1700000000000 },
    { term: '第二批术语', explain: 'e', chapterId: CH, at: 1700000000000 },
  ]);
  assert.deepEqual(storage.map.get(SKEY).terms, []);
  assert.deepEqual(analyzer.terms().map((t) => t.term), ['新术语', 'ABC', '第二批术语']);
});

test('术语缓存超过 2000 条时丢弃最旧的', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: Array.from({ length: 2000 }, (_, i) => cachedTerm(`旧${i}`, 'Section0.xhtml', i)) });
  const { analyzer } = setup({ storage, handler: withTerms([{ term: '新甲', explain: 'a' }, { term: '新乙', explain: 'b' }]) });
  await analyzer.analyzePending(CH, paras(1));
  const items = storage.map.get(TKEY).items;
  assert.equal(items.length, 2000);
  assert.equal(items[0].term, '旧2'); // 最旧的两条被丢掉
  assert.deepEqual(items.slice(-2).map((t) => t.term), ['新甲', '新乙']);
});

test('术语缓存只从存储读一次，并发的两个章节流程共用同一份内存数据', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('旧术语')] });
  let reads = 0;
  const get = storage.get.bind(storage);
  storage.get = async (key) => {
    if (key === TKEY) reads += 1;
    return get(key);
  };
  const CH2 = 'Section2.xhtml';
  const { analyzer } = setup({
    storage,
    handler: ({ messages }) => {
      const user = messages[messages.length - 1].content;
      const ids = [...user.matchAll(/^\[(p\d+)\]/gm)].map((m) => m[1]);
      return withTerms([{ term: user.includes(CH2) ? '二章术语' : '一章术语', explain: 'e' }])({ ids });
    },
  });
  const inCh2 = paras(1).map((p) => ({ ...p, chapterId: CH2 }));
  await Promise.all([analyzer.analyzePending(CH, paras(1)), analyzer.analyzePending(CH2, inCh2)]);
  assert.equal(reads, 1);
  const items = storage.map.get(TKEY).items;
  assert.deepEqual(items.map((t) => t.term).sort(), ['一章术语', '二章术语', '旧术语'].sort());
  // 两个流程各自写回的都是整份缓存，不会互相覆盖
  assert.equal(items.length, 3);
});

test('terms() 在读进内存之前是空数组，loadTerms() 之后是缓存内容；缓存里的坏条目被丢掉', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('甲'), null, { term: '', explain: 'x' }, { term: '乙' }, 'x', { term: '丙', explain: 'c' }] });
  const { analyzer } = setup({ storage });
  assert.deepEqual(analyzer.terms(), []);
  const loaded = await analyzer.loadTerms();
  assert.deepEqual(loaded.map((t) => t.term), ['甲', '丙']);
  assert.equal(analyzer.terms(), loaded);
  assert.deepEqual(analyzer.terms()[1], { term: '丙', explain: 'c', chapterId: '', at: 0 });

  const empty = setup();
  assert.deepEqual(await empty.analyzer.loadTerms(), []);
  for (const bad of [null, 5, 'x', {}, { items: 'x' }]) {
    const b = mockStorage();
    b.map.set(TKEY, bad);
    assert.deepEqual(await setup({ storage: b }).analyzer.loadTerms(), [], String(bad));
  }
});

test('清除本章缓存：缓存里这一章解释过的术语一并删掉，别的章的保留，重新分析时可以再解释一次', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('别章术语', 'Section9.xhtml')] });
  const { analyzer, client } = setup({ storage, handler: withTerms([{ term: '本章术语', explain: 'e' }]) });
  await analyzer.analyzePending(CH, paras(1));
  assert.deepEqual(storage.map.get(TKEY).items.map((t) => t.term), ['别章术语', '本章术语']);

  await analyzer.clearChapter(CH);
  assert.deepEqual(storage.map.get(TKEY).items.map((t) => t.term), ['别章术语']);
  assert.deepEqual(analyzer.terms().map((t) => t.term), ['别章术语']);

  // 重新分析：本章术语不在名单里，模型可以再解释一次
  await analyzer.analyzePending(CH, parasWith('这里有本章术语。'));
  assert.ok(!client.calls[1].last.includes(KNOWN_TERMS_HEAD));
  assert.deepEqual(storage.map.get(TKEY).items.map((t) => t.term), ['别章术语', '本章术语']);
});

test('清除本章缓存时，术语缓存里没有这一章的术语就不写存储', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('别章术语', 'Section9.xhtml')] });
  let writes = 0;
  const set = storage.set.bind(storage);
  storage.set = async (key, value) => {
    if (key === TKEY) writes += 1;
    return set(key, value);
  };
  const { analyzer } = setup({ storage });
  await analyzer.analyzePending(CH, paras(1));
  await analyzer.clearChapter(CH);
  assert.equal(writes, 0);
});

test('等术语缓存读进来的时候这一章被清掉：不发请求，也不写回', async () => {
  const gate = deferred();
  const storage = mockStorage();
  const get = storage.get.bind(storage);
  storage.get = async (key) => {
    if (key === TKEY) await gate.promise;
    return get(key);
  };
  const { analyzer, client } = setup({ storage });
  const running = analyzer.analyzePending(CH, paras(2));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(client.calls.length, 0);
  const clearing = analyzer.clearChapter(CH);
  gate.resolve();
  await Promise.all([running, clearing]);
  assert.equal(client.calls.length, 0);
  assert.ok(!storage.map.has(SKEY) && !storage.map.has(RKEY));
});

// ---------- 中途整理 ----------

const MERGE_MARK = '上次整理的结果';

function mergeContent(points) {
  return JSON.stringify({ points });
}

// 先分析一章，让它有 session；之后的整理请求都由 merge handler 应答
async function mergeSetup(mergeHandler) {
  const ctx = setup({
    handler: ({ last, ids, idx }) => {
      if (last.includes(MERGE_MARK)) return mergeHandler({ last, idx });
      return undefined;
    },
  });
  await ctx.analyzer.analyzePending(CH, paras(2));
  return ctx;
}

test('mergePoints 成功：独立请求，只有 system 和 user 两条，写入 rolling，用量计入这一章，不进对话历史', async () => {
  const { analyzer, client, storage } = await mergeSetup(() => ({
    content: mergeContent([{ point: '合并一', ids: ['p0', 'p999'] }, { point: '合并二', ids: ['p100'] }]),
  }));
  const before = structuredClone(storage.map.get(SKEY));
  const r = await analyzer.mergePoints(CH, {
    previous: [{ point: '旧整理', ids: ['p0'] }],
    added: [{ point: '新甲', ids: ['p100'] }, { point: '新乙', ids: ['p0'] }],
  });
  assert.deepEqual(r, { ok: true, error: null });

  const call = client.calls[1];
  assert.equal(call.messages.length, 2);
  assert.deepEqual(call.messages[0], { role: 'system', content: MERGE_PROMPT });
  assert.equal(call.messages[1].role, 'user');
  assert.ok(call.messages[1].content.includes('1. 旧整理（p0）'));
  assert.ok(call.messages[1].content.includes('2. 新乙（p0）'));
  assert.equal(call.maxTokens, 6000);

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.rolling, {
    points: [{ point: '合并一', ids: ['p0'] }, { point: '合并二', ids: ['p100'] }], // p999 不在输入里，被去掉
    covered: ['新甲', '新乙'],
    at: 1700000000000,
  });
  assert.deepEqual(session.messages, before.messages, '整理请求不进章节对话历史');
  assert.equal(session.usage.requests, before.usage.requests + 1);
  assert.equal(session.usage.promptHit, before.usage.promptHit + 60);
  assert.deepEqual(Object.keys(session.batches.at(-1)).sort(), ['at', 'chars', 'error', 'kind', 'ms', 'ok', 'paragraphs', 'usage']);
  assert.equal(session.batches.at(-1).kind, 'merge');
  assert.equal(session.batches.at(-1).ok, true);
  assert.deepEqual(session.results, before.results);
});

test('mergePoints 的 covered：上次整理的 covered 加上这次 added 的文字，去重；基础可以是清单', async () => {
  let n = 0;
  const { analyzer, storage } = await mergeSetup(() => ({ content: mergeContent([{ point: `整理${++n}`, ids: ['p0'] }]) }));
  await analyzer.mergePoints(CH, { previous: [], added: [{ point: '甲', ids: ['p0'] }, { point: '乙', ids: ['p0'] }] });
  assert.deepEqual(storage.map.get(SKEY).rolling.covered, ['甲', '乙']);
  await analyzer.mergePoints(CH, { previous: [{ point: '整理1', ids: ['p0'] }], added: [{ point: '丙', ids: ['p0'] }, { point: '乙', ids: ['p0'] }] });
  assert.deepEqual(storage.map.get(SKEY).rolling.covered, ['甲', '乙', '丙']);

  // 最近一次整理是较新的清单时，covered 在清单的 covered 上累加
  const session = await analyzer.getSession(CH);
  session.checklist = { overview: 'o', checklist: [], covered: ['清单覆盖'], chapterEnd: false, at: 1700000000001 };
  await analyzer.mergePoints(CH, { previous: [], added: [{ point: '丁', ids: ['p0'] }] });
  assert.deepEqual(storage.map.get(SKEY).rolling.covered, ['清单覆盖', '丁']);
});

test('mergePoints 失败（接口错误、空内容、非法 json、被截断、没有有效要点）：不改 rolling，记失败日志，不进历史', async () => {
  const cases = [
    ['抛异常', () => { throw new ApiError(500, 'boom'); }, '500 boom'],
    ['空内容', () => ({ content: '  ' }), '返回内容为空'],
    ['非法 json', () => ({ content: 'not json' }), '返回内容不是合法的 json'],
    ['被截断', () => ({ content: '{"points":[', finishReason: 'length' }), '输出被截断'],
    ['没有有效要点', () => ({ content: mergeContent([{ point: '  ', ids: ['p0'] }, null]) }), '返回里没有有效的整理结果'],
    ['结构不对', () => ({ content: '{"keyPoints":[{"point":"a"}]}' }), '返回里没有有效的整理结果'],
  ];
  for (const [name, handler, expected] of cases) {
    const { analyzer, storage } = await mergeSetup(handler);
    const session = await analyzer.getSession(CH);
    session.rolling = { points: [{ point: '原来的', ids: [] }], covered: ['x'], at: 5 };
    const messagesBefore = structuredClone(session.messages);
    const r = await analyzer.mergePoints(CH, { previous: [], added: [{ point: '新', ids: ['p0'] }] });
    assert.equal(r.ok, false, name);
    assert.ok(r.error.includes(expected), `${name}：${r.error}`);
    assert.deepEqual(session.rolling, { points: [{ point: '原来的', ids: [] }], covered: ['x'], at: 5 }, name);
    assert.deepEqual(session.messages, messagesBefore, name);
    const log = storage.map.get(SKEY).batches.at(-1);
    assert.equal(log.kind, 'merge', name);
    assert.equal(log.ok, false, name);
    assert.ok(log.error.includes(expected), name);
  }
});

test('mergePoints：用量照计（重试的空内容也是请求），没有 added 时不发请求，缓存被清掉后不写回', async () => {
  const { analyzer, client, storage } = await mergeSetup(({ idx }) => (idx === 1 ? { content: '  ' } : { content: mergeContent([{ point: 'a', ids: [] }]) }));
  const requests = storage.map.get(SKEY).usage.requests;
  const r = await analyzer.mergePoints(CH, { previous: [], added: [{ point: 'x', ids: ['p0'] }] });
  assert.equal(r.ok, true); // 空内容重试了一次
  assert.equal(client.calls.length, 3);
  assert.equal(storage.map.get(SKEY).usage.requests, requests + 2);

  assert.deepEqual(await analyzer.mergePoints(CH, { previous: [], added: [] }), { ok: false, error: '没有要整理的要点' });
  assert.deepEqual(await analyzer.mergePoints(CH, {}), { ok: false, error: '没有要整理的要点' });
  assert.equal(client.calls.length, 3);

  // 请求发出后这一章被清掉：不写回
  const gate = deferred();
  const ctx = await mergeSetup(async () => {
    await gate.promise;
    return { content: mergeContent([{ point: 'a', ids: [] }]) };
  });
  const pending = ctx.analyzer.mergePoints(CH, { previous: [], added: [{ point: 'x', ids: ['p0'] }] });
  await until(() => ctx.client.calls.length === 2);
  await ctx.analyzer.clearChapter(CH);
  gate.resolve();
  const res = await pending;
  assert.equal(res.ok, false);
  assert.ok(!ctx.storage.map.has(SKEY));
});

test('生成清单：写入 chapterEnd 和 covered；不传参数时 chapterEnd 为 false、covered 为空数组', async () => {
  const handler = ({ last }) =>
    last.includes('要点清单') ? { content: JSON.stringify({ overview: '概要', checklist: [{ point: '要点', paragraphIds: ['p0'] }] }) } : undefined;
  const a = setup({ handler });
  assert.deepEqual(await a.analyzer.generateChecklist(CH, paras(2), { chapterEnd: true, covered: ['甲', '乙', '甲', 3] }), { ok: true, error: null });
  assert.deepEqual(a.storage.map.get(SKEY).checklist, {
    overview: '概要',
    checklist: [{ point: '要点', paragraphIds: ['p0'] }],
    covered: ['甲', '乙'],
    chapterEnd: true,
    at: 1700000000000,
  });
  assert.equal(a.storage.map.get(SKEY).messages.length, 2, '清单这一轮仍不进历史');

  const b = setup({ handler });
  await b.analyzer.generateChecklist(CH, paras(2));
  assert.equal(b.storage.map.get(SKEY).checklist.chapterEnd, false);
  assert.deepEqual(b.storage.map.get(SKEY).checklist.covered, []);
  const c = setup({ handler });
  await c.analyzer.generateChecklist(CH, paras(2), { chapterEnd: 'yes', covered: 'x' });
  assert.equal(c.storage.map.get(SKEY).checklist.chapterEnd, false, '只有 true 才算章末');
  assert.deepEqual(c.storage.map.get(SKEY).checklist.covered, []);
});

test('已经有章末清单时，手动重新生成保留 chapterEnd 为 true；原来是手动清单时仍是 false', async () => {
  const handler = ({ last }) =>
    last.includes('要点清单') ? { content: JSON.stringify({ overview: '概要', checklist: [{ point: '要点', paragraphIds: ['p0'] }] }) } : undefined;
  const { analyzer, storage } = setup({ handler });
  await analyzer.generateChecklist(CH, paras(2), { chapterEnd: true, covered: ['甲'] });
  await analyzer.generateChecklist(CH, paras(2), { chapterEnd: false, covered: ['甲', '乙'] });
  let c = storage.map.get(SKEY).checklist;
  assert.equal(c.chapterEnd, true, '自动章末整理过的章，手动重新生成不能让自动整理再来一次');
  assert.deepEqual(c.covered, ['甲', '乙']);

  const manual = setup({ handler });
  await manual.analyzer.generateChecklist(CH, paras(2), { chapterEnd: false });
  await manual.analyzer.generateChecklist(CH, paras(2), { chapterEnd: false });
  c = manual.storage.map.get(SKEY).checklist;
  assert.equal(c.chapterEnd, false);
});

test('生成清单失败时不写入 chapterEnd 和 covered，原来的清单保持不变', async () => {
  const { analyzer, storage } = setup({ handler: ({ last }) => (last.includes('要点清单') ? { content: 'not json' } : undefined) });
  await analyzer.analyzePending(CH, paras(2));
  const session = await analyzer.getSession(CH);
  session.checklist = { overview: '旧', checklist: [], covered: ['旧'], chapterEnd: false, at: 1 };
  const r = await analyzer.generateChecklist(CH, paras(2), { chapterEnd: true, covered: ['新'] });
  assert.equal(r.ok, false);
  assert.deepEqual(storage.map.get(SKEY).checklist, { overview: '旧', checklist: [], covered: ['旧'], chapterEnd: false, at: 1 });
});

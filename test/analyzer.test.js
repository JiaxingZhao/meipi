import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAnalyzer,
  planBatches,
  splitBatch,
  selectCandidates,
  emptySession,
  keySentences,
  summarizeResults,
  contextAfter,
  coveredResults,
  dropCoveredResults,
} from '../src/lib/analyzer.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, SUPPLEMENT_NOTE, KNOWN_TERMS_HEAD, BATCH_TAIL, SECTIONS_HEAD, CONTEXT_HEAD } from '../src/lib/prompt.js';
import { ApiError } from '../src/lib/deepseek.js';
import { ANALYZE, sessionKey, resultKey, termsKey } from '../src/lib/config.js';
import { segmentChapter } from '../src/lib/segment.js';
import { makePage, chars } from './helpers.js';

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
// sectionTop 默认给空数组，和提示词要求的一样（没有列出小节时给空数组）；传 null 时整个键不写，模拟模型漏写。
function validContent(ids, { omit = [], label = 'evidence', keys = {}, sectionTop = [] } = {}) {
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
    ...(sectionTop === null ? {} : { sectionTop }),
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
  // 标题跟着自己后面的段落走。前一半的后文就是后一半的开头（含第二节的标题），所以只看后文参考之前的部分
  const beforeContext = (last) => last.split(CONTEXT_HEAD)[0];
  assert.ok(beforeContext(client.calls[1].last).includes('## 第一节'));
  assert.ok(!beforeContext(client.calls[1].last).includes('## 第二节'));
  assert.ok(beforeContext(client.calls[2].last).includes('## 第二节'));
  assert.ok(!beforeContext(client.calls[2].last).includes('## 第一节'));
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

test('getQueued：一轮进行中是这一轮的全部候选（包括还没发出的批次），结束后为空', async () => {
  const gate0 = deferred();
  const gate1 = deferred();
  const { analyzer, client } = setup({
    maxBatchChars: 20, // 每批 2 段，6 段共 3 批
    handler: async ({ idx }) => {
      if (idx === 0) await gate0.promise;
      if (idx === 1) await gate1.promise;
    },
  });
  const all = ['p0', 'p100', 'p200', 'p300', 'p400', 'p500'];
  assert.equal(analyzer.getQueued(CH).size, 0); // 还没有这一章的流程
  const running = analyzer.analyzePending(CH, paras(6));
  await until(() => client.calls.length === 1);
  // 第一批正在请求：inflight 只有这一批，queued 是整轮
  assert.deepEqual([...analyzer.getInflight(CH)], ['p0', 'p100']);
  assert.deepEqual([...analyzer.getQueued(CH)], all);

  gate0.resolve();
  await until(() => client.calls.length === 2);
  // 第二批正在请求：第一批已经有结果，但这一轮还没结束，queued 不变
  assert.deepEqual([...analyzer.getInflight(CH)], ['p200', 'p300']);
  assert.deepEqual([...analyzer.getQueued(CH)], all);

  gate1.resolve();
  const summary = await running;
  assert.equal(summary.error, null);
  assert.equal(client.calls.length, 3);
  assert.equal(analyzer.getQueued(CH).size, 0);
});

test('getQueued：留后的段落不在里面；补充轮和正常段落都算', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx }) => {
      if (idx === 1) await gate.promise;
    },
  });
  // 先分析靠后的一段，之后位置更靠前的段落是补充轮
  await analyzer.analyzePending(CH, [para(0, { start: 1000, pageIds: ['pgA'] })]);
  assert.equal(analyzer.getQueued(CH).size, 0);
  const list = [
    para(1, { start: 100, pageIds: ['pgA'] }),
    para(2, { start: 200, pageIds: ['pgA'] }),
    para(3, { start: 2000, pageIds: ['pgB'] }),
    para(4, { start: 2100, pageIds: ['pgB'] }),
    para(5, { start: 2200, pageIds: ['pgC'] }), // 最后一页，又不是可见页：留后
    para(0, { start: 1000, pageIds: ['pgA'] }),
  ].sort((a, b) => a.start - b.start);
  const running = analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  await until(() => client.calls.length === 2);
  assert.deepEqual([...analyzer.getQueued(CH)].sort(), ['p100', 'p200', 'p2000', 'p2100']);
  gate.resolve();
  await running;
  assert.equal(analyzer.getQueued(CH).size, 0);
});

test('getQueued：运行中被追加的 rerun 开始后，是 rerun 自己的候选；rerun 结束后为空', async () => {
  const gate0 = deferred();
  const gate1 = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx }) => {
      if (idx === 0) await gate0.promise;
      if (idx === 1) await gate1.promise;
    },
  });
  const all = paras(4);
  const first = analyzer.analyzePending(CH, all.slice(0, 2));
  await until(() => client.calls.length === 1);
  assert.deepEqual([...analyzer.getQueued(CH)], ['p0', 'p100']);
  const second = analyzer.analyzePending(CH, all); // 只设 rerun 标记，这一轮的 queued 不变
  assert.deepEqual([...analyzer.getQueued(CH)], ['p0', 'p100']);
  gate0.resolve();
  await until(() => client.calls.length === 2);
  assert.deepEqual([...analyzer.getQueued(CH)], ['p200', 'p300']);
  gate1.resolve();
  await Promise.all([first, second]);
  assert.equal(analyzer.getQueued(CH).size, 0);
});

test('getQueued：接口错误中止后为空，之后可以再排', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    maxBatchChars: 20,
    handler: async ({ idx }) => {
      if (idx === 0) {
        await gate.promise;
        throw new ApiError(401, 'Authentication Fails');
      }
    },
  });
  const running = analyzer.analyzePending(CH, paras(6));
  await until(() => client.calls.length === 1);
  assert.equal(analyzer.getQueued(CH).size, 6);
  gate.resolve();
  const summary = await running;
  assert.equal(summary.error, '401 Authentication Fails');
  assert.equal(analyzer.getQueued(CH).size, 0); // 后面两批没有发出，也不再算排队
  assert.equal(analyzer.isRunning(CH), false);

  // 修好之后重新分析：queued 重新记下这一轮的候选
  await analyzer.analyzePending(CH, paras(6));
  assert.equal(analyzer.getQueued(CH).size, 0);
  assert.equal(client.calls.length, 4);
});

test('getQueued：本章缓存被清掉后流程自己停下，queued 也清空', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    maxBatchChars: 20,
    handler: async ({ idx }) => {
      if (idx === 0) await gate.promise;
    },
  });
  const running = analyzer.analyzePending(CH, paras(6));
  await until(() => client.calls.length === 1);
  assert.equal(analyzer.getQueued(CH).size, 6);
  await analyzer.clearChapter(CH);
  gate.resolve();
  await running;
  assert.equal(client.calls.length, 1);
  assert.equal(analyzer.getQueued(CH).size, 0);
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
  // 贪心是 [30, 30, 10]，批数是 3；均分后同样 3 批，每批不超过 ceil(70 / 3) = 24 段，也不超过 30 段的上限
  assert.deepEqual(batches.map((b) => b.length), [24, 24, 22]);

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

// 每段文字长度各不相同的候选段落，id 是 'p' + 序号 * 100。
function lenParas(lens) {
  return lens.map((len, i) => para(i, { text: '字'.repeat(len) }));
}
function batchChars(batches) {
  return batches.map((b) => b.filter((p) => p.kind !== 'heading').reduce((sum, p) => sum + p.text.length, 0));
}
function planAll(list, opts) {
  return planBatches(list, new Set(list.filter((p) => p.kind !== 'heading').map((p) => p.id)), opts);
}

test('均分批：34 段切成 17 加 17，31 段切成 16 加 15，不再出现很小的尾批', () => {
  const opts = { maxChars: 4000, maxParagraphs: 30 };
  // 每段 100 字：34 段共 3400 字，字数没到上限，先碰到 30 段的上限；贪心是 30 加 4
  assert.deepEqual(planAll(lenParas(Array(34).fill(100)), opts).map((b) => b.length), [17, 17]);
  assert.deepEqual(planAll(lenParas(Array(31).fill(100)), opts).map((b) => b.length), [16, 15]);
  // 每段 110 字，同样 34 段
  assert.deepEqual(planAll(lenParas(Array(34).fill(110)), opts).map((b) => b.length), [17, 17]);
  // 三批的情况：61 段贪心是 30、30、1
  assert.deepEqual(planAll(lenParas(Array(61).fill(100)), opts).map((b) => b.length), [21, 21, 19]);
  // 均分后顺序不变：每个段落恰好出现一次，按原来的先后
  const list = lenParas(Array(34).fill(100));
  assert.deepEqual(planAll(list, opts).flat().map((p) => p.id), list.map((p) => p.id));
});

test('均分批：不超过上限时还是一批，和以前一样；没有候选时没有批', () => {
  const opts = { maxChars: 4000, maxParagraphs: 30 };
  assert.deepEqual(planAll(lenParas(Array(30).fill(100)), opts).map((b) => b.length), [30]);
  assert.deepEqual(planAll(lenParas(Array(7).fill(100)), opts).map((b) => b.length), [7]);
  assert.deepEqual(planAll(lenParas([3999, 1]), opts).map((b) => b.length), [2]); // 恰好 4000 字，放得下
  assert.deepEqual(planAll([], opts), []);
  assert.deepEqual(planBatches(lenParas([100, 100]), new Set(), opts), []);
});

test('均分批：按字数切开时前后批的字数接近，每批仍不超过字数上限', () => {
  const opts = { maxChars: 1800, maxParagraphs: 30 };
  const lens = [100, 200, 100, 300, 500, 300, 200, 100, 300, 500, 500, 500, 100, 400, 300, 200, 200, 100, 400, 100, 300];
  const batches = planAll(lenParas(lens), opts);
  // 贪心是 [8, 4, 8, 1] 段，各批 1800、1800、1800、300 字，最后一批只有 300 字
  assert.deepEqual(batches.map((b) => b.length), [6, 5, 6, 4]);
  assert.deepEqual(batchChars(batches), [1500, 1600, 1700, 900]);
  assert.ok(batchChars(batches).every((c) => c <= opts.maxChars));

  // 另一组：13 段，贪心是 1600、1600、400 字
  const lens2 = [100, 200, 200, 100, 300, 400, 300, 200, 400, 400, 300, 300, 400];
  const b2 = planAll(lenParas(lens2), { maxChars: 1700, maxParagraphs: 30 });
  assert.deepEqual(batchChars(b2), [900, 1300, 1400]);
});

test('均分批：批数不会比贪心多；两个上限交替起作用、均分反而多出一批时仍用贪心的结果', () => {
  // 贪心是 [3, 2, 1, 1, 2] 共 5 批；按均分的上限（段数 2、字数 100）重新切会得到 6 批，这时不用它
  const lens = [11, 1, 51, 51, 11, 51, 51, 21, 41];
  const batches = planAll(lenParas(lens), { maxChars: 70, maxParagraphs: 4 });
  assert.deepEqual(batches.map((b) => b.length), [3, 2, 1, 1, 2]);
  assert.deepEqual(batchChars(batches), [63, 62, 51, 51, 62]);
  // 另一组：两段各 71 字都超过 60 字的上限，各自成一批；后面几段 55 字
  const lens2 = [71, 71, 11, 21, 21, 1, 1];
  assert.deepEqual(planAll(lenParas(lens2), { maxChars: 60, maxParagraphs: 5 }).map((b) => b.length), [1, 1, 5]);
});

test('均分批：单段超过上限自己成一批，不拖累别的批', () => {
  const lens = [10, 10, 10, 500, 10, 10, 10];
  const batches = planAll(lenParas(lens), { maxChars: 100, maxParagraphs: 30 });
  assert.deepEqual(batches.map((b) => b.length), [3, 1, 3]);
  assert.deepEqual(batchChars(batches), [30, 500, 30]);
  // 前面是 34 个短段落，后面跟一个超长段：超长段单独一批。最长一段的字数很大，字数上限放得很宽，
  // 均分会得到 [12, 12, 10, 1] 共 4 批，比贪心的 3 批多，所以仍用贪心的结果
  const list = lenParas([...Array(34).fill(100), 5000]);
  const b2 = planAll(list, { maxChars: 4000, maxParagraphs: 30 });
  assert.deepEqual(b2.map((b) => b.length), [30, 4, 1]);
  assert.equal(b2[2][0].text.length, 5000);
});

test('均分批：标题跟着后面第一个入选段落走，不会因为均分换到别的批；后面的段落不入选时标题作废', () => {
  const texts = Array.from({ length: 34 }, (_, i) => para(i, { text: '字'.repeat(100) }));
  // 在第 17 段（均分后第二批的第一段）前面放一个标题，在第 5 段前面也放一个
  const list = [];
  texts.forEach((p, i) => {
    if (i === 5 || i === 17) list.push(heading(i, `标题${i}`));
    list.push(p);
  });
  const batches = planAll(list, { maxChars: 4000, maxParagraphs: 30 });
  assert.deepEqual(batchChars(batches), [1700, 1700]);
  assert.deepEqual(batches.map((b) => b.filter((p) => p.kind !== 'heading').length), [17, 17]);
  // 第 17 段的标题在第二批的最前面，第 5 段的标题在第一批里紧挨着第 5 段
  assert.equal(batches[1][0].text, '标题17');
  assert.equal(batches[1][1].id, texts[17].id);
  const at = batches[0].findIndex((p) => p.text === '标题5');
  assert.equal(batches[0][at + 1].id, texts[5].id);
  // 每个标题只出现一次，整体顺序不变
  assert.deepEqual(batches.flat().map((p) => p.id), list.map((p) => p.id));

  // 标题后面紧跟的段落不入选：标题作废，不会被带到后面的批次里
  const skipIds = new Set(texts.map((p) => p.id));
  skipIds.delete(texts[17].id);
  const b2 = planBatches(list, skipIds, { maxChars: 4000, maxParagraphs: 30 });
  assert.ok(!b2.flat().some((p) => p.text === '标题17'));
});

test('均分批：一次补齐 34 段，发出去的是 17 段加 17 段两个请求，每段只分析一次', async () => {
  const { analyzer, client, storage } = setup();
  await analyzer.analyzePending(CH, paras(34));
  assert.deepEqual(client.calls.map((c) => c.ids.length), [17, 17]);
  assert.deepEqual(client.calls.flatMap((c) => c.ids), paras(34).map((p) => p.id));
  assert.equal(Object.keys(storage.map.get(RKEY)).length, 34);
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
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'chars', 'contextChars', 'error', 'ms', 'ok', 'paragraphs', 'sections', 'tops', 'usage'].sort());
  assert.deepEqual([entry.sections, entry.tops], [0, 0]); // 一章只有一节、还没结束，没有列出小节
  assert.equal(entry.contextChars, 0); // 最后一批后面没有内容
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
      if (last.startsWith(SECTIONS_HEAD)) return { content: '{"sectionTop":[]}' };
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
  // 清单先让分析流程跑完（includeTrailing）：这一章已经读完，最后一节结束了，没有待分析的段落，
  // 所以先发一次单独的小节重点请求，再发清单请求
  assert.equal(client.calls.length, 3);
  assert.ok(client.calls[1].last.startsWith(SECTIONS_HEAD));
  assert.ok(client.calls[2].last.includes('要点清单'));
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

test('结果里没有 page、para：页码改由侧边栏按阅读器的全书页码表现算，不再记在结果里', async () => {
  // 版面：第 1 页段落 A、B，B 延续到第 2 页，第 2 页还有 C；段落里有 firstPageIndex，算章内页码的条件都齐
  const page1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(10, 3) }],
  });
  const page2 = makePage({
    beginOffset: page1.endOffset,
    pageIndex: 1,
    lines: [{ text: chars(10, 4) }, { text: chars(4, 5) }, { text: chars(8, 6), x: 80 }, { text: chars(10, 7) }],
  });
  const { paragraphs } = segmentChapter([page1, page2]);
  assert.equal(paragraphs.length, 3);
  const [a, b, c] = paragraphs;
  assert.deepEqual(b.pageIds, [page1.pageId, page2.pageId]);
  assert.ok(Number.isFinite(a.firstPageIndex));

  const { analyzer, storage } = setup();
  await analyzer.analyzePending(CH, paragraphs, { includeTrailing: true });
  const session = storage.map.get(SKEY);
  assert.deepEqual(Object.keys(session.results), [a.id, b.id, c.id]);
  for (const r of Object.values(session.results)) {
    assert.ok(!Object.hasOwn(r, 'page') && !Object.hasOwn(r, 'para'));
    assert.equal(r.batch, 1);
  }
  // 给 result key 的精简结果同样没有这两个字段
  for (const r of Object.values(storage.map.get(RKEY))) assert.ok(!Object.hasOwn(r, 'page') && !Object.hasOwn(r, 'para'));
});

test('模型标成 heading 的段落照常写进结果，结果里没有 page、para', async () => {
  const { paragraphs } = segmentChapter([
    makePage({
      beginOffset: 0,
      pageIndex: 0,
      lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(4, 3) }],
    }),
  ]);
  const [a, b] = paragraphs;
  const { analyzer, storage } = setup({
    handler: ({ ids }) => {
      const obj = JSON.parse(validContent(ids));
      for (const item of obj.paragraphs) if (item.id === a.id) item.label = 'heading';
      return { content: JSON.stringify(obj) };
    },
  });
  await analyzer.analyzePending(CH, paragraphs, { includeTrailing: true });
  const session = storage.map.get(SKEY);
  assert.equal(session.results[a.id].label, 'heading');
  for (const id of [a.id, b.id]) {
    assert.ok(!Object.hasOwn(session.results[id], 'page') && !Object.hasOwn(session.results[id], 'para'));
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
  assert.equal(PROMPT_VERSION, 14);
});

test('promptVersion 与当前不同的旧 session 被丢弃：没有这个字段（v0.1 的旧数据）、v0.2 的版本号 2、v0.6 的版本号 4、v0.8 的版本号 5、v0.9 的版本号 6、v0.11 的版本号 7、v0.14 的版本号 8、v0.15 的版本号 9、v0.19 的版本号 10、v0.22 的版本号 11、v0.26 的版本号 12、v0.28 的版本号 13 和其他版本号都一样', async () => {
  for (const version of [undefined, 1, 2, 0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, '6', '7', '8', '9', '10', '11', '12', '13', '14', null]) {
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
  assert.deepEqual(r.byLabel, { core: 1, evidence: 2, example: 1, filler: 1, repeat: 1, heading: 0, exercise: 0 });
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

test('summarizeResults：heading 结果计入已分析和各类段数，但不计入正文字数，候选划线占比不被标题稀释', () => {
  const r = summarizeResults({
    p0: { label: 'evidence', skippable: false, chars: 100, keyChars: 20, spans: [[0, 9, 'claim', 2]] },
    p1: { label: 'heading', skippable: false, chars: 50, keyChars: 0, spans: [] },
    p2: { label: 'heading', skippable: false, chars: 50, keyChars: 0, spans: [] },
  });
  assert.equal(r.analyzed, 3);
  assert.equal(r.byLabel.heading, 2);
  assert.equal(r.skippable, 0);
  assert.equal(r.chars, 100);
  assert.equal(r.keyChars, 20);
  assert.equal(r.ratio, 20 / 100);
  // 只有标题时没有正文，占比为 null
  assert.equal(summarizeResults({ p1: { label: 'heading', skippable: false, chars: 50, keyChars: 0 } }).ratio, null);
});

test('summarizeResults：exercise 结果计入已分析和各类段数，但不计入正文字数，候选划线占比不被练习题稀释', () => {
  const r = summarizeResults({
    p0: { label: 'evidence', skippable: false, chars: 100, keyChars: 20, spans: [[0, 9, 'claim', 2]] },
    p1: { label: 'exercise', skippable: false, chars: 60, keyChars: 0, spans: [] },
    p2: { label: 'heading', skippable: false, chars: 10, keyChars: 0, spans: [] },
    p3: { label: 'exercise', skippable: false, chars: 40, keyChars: 0, spans: [] },
  });
  assert.equal(r.analyzed, 4);
  assert.equal(r.byLabel.exercise, 2);
  assert.equal(r.byLabel.heading, 1);
  assert.equal(r.skippable, 0);
  assert.equal(r.chars, 100);
  assert.equal(r.keyChars, 20);
  assert.equal(r.ratio, 20 / 100);
  // 只有练习题时没有正文，占比为 null
  assert.equal(summarizeResults({ p1: { label: 'exercise', skippable: false, chars: 50, keyChars: 0 } }).ratio, null);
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
    assert.deepEqual(r.byLabel, { core: 0, evidence: 0, example: 0, filler: 0, repeat: 0, heading: 0, exercise: 0 });
    assert.deepEqual(r.byMark, { claim: 0, method: 0, fact: 0 });
  }
  // chars 为 0 的结果不会造成除零
  assert.equal(summarizeResults({ p0: { label: 'core', skippable: false, chars: 0, keyChars: 0 } }).ratio, null);
  // 未知的 label 不计入各类，但仍算已分析
  const odd = summarizeResults({ p0: { label: 'bogus', skippable: false, chars: 10, keyChars: 5 } });
  assert.equal(odd.analyzed, 1);
  assert.deepEqual(odd.byLabel, { core: 0, evidence: 0, example: 0, filler: 0, repeat: 0, heading: 0, exercise: 0 });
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

test('同一个术语的不同写法（只差"的"、间隔号）：不新加一条，记成最早那条的别名，解释不变；正文里出现别名时名单里列别名', async () => {
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids }) =>
      withTerms(
        idx === 0
          ? [
              { term: '有限的理性', explain: '最早的解释' },
              { term: '有限理性', explain: '同一批里的另一种写法' },
              { term: '有限理性（Bounded Rationality）', explain: '和已有的别名只差末尾括号，不再记' },
            ]
          : [
              { term: '亚当·斯密', explain: 'e' },
              { term: '亚当・斯密', explain: '间隔号不同' },
              { term: '有限理性', explain: '又解释一遍' },
            ],
      )({ ids }),
  });
  // 两批：第二批正文里只出现了别名"有限理性"
  await analyzer.analyzePending(CH, [...paras(2), para(2, { text: '这段用到有限理性。' }), para(3)]);
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[1].last.includes(`${KNOWN_TERMS_HEAD}有限理性\n`), client.calls[1].last);
  assert.deepEqual(storage.map.get(TKEY).items, [
    { term: '有限的理性', explain: '最早的解释', chapterId: CH, at: 1700000000000, aliases: ['有限理性'] },
    { term: '亚当·斯密', explain: 'e', chapterId: CH, at: 1700000000000, aliases: ['亚当・斯密'] },
  ]);
  assert.equal(analyzer.terms().length, 2);
});

test('读入术语缓存时，以前存下的同一术语的不同写法合并成一条：保留最早那条和它的解释，写回存储，日志记一条"合并重复术语"', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, {
    items: [
      cachedTerm('有限的理性', 'Section1.xhtml', 1),
      cachedTerm('边际效用', 'Section1.xhtml', 2),
      cachedTerm('有限理性', 'Section2.xhtml', 3),
      cachedTerm('亚当・斯密', 'Section2.xhtml', 4),
      // 后面这条自己带着别名：别名一起并过去，和已有写法匹配键相同的不重复记
      { ...cachedTerm('亚当·斯密', 'Section3.xhtml', 5), aliases: ['亚当 斯密', '亚当・斯密', '', 7] },
    ],
  });
  const { analyzer, events } = setupTrace({ storage });
  const items = await analyzer.loadTerms();
  assert.deepEqual(items, [
    { term: '有限的理性', explain: '解释有限的理性', chapterId: 'Section1.xhtml', at: 1, aliases: ['有限理性'] },
    { term: '边际效用', explain: '解释边际效用', chapterId: 'Section1.xhtml', at: 2 },
    { term: '亚当・斯密', explain: '解释亚当・斯密', chapterId: 'Section2.xhtml', at: 4, aliases: ['亚当·斯密', '亚当 斯密'] },
  ]);
  assert.deepEqual(storage.map.get(TKEY), { items });
  const actions = events.filter((e) => e.type === 'action' && e.name === '合并重复术语');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].detail, '合并了 2 条写法不同的重复术语'); // 只有条数，不含术语名
});

test('读入术语缓存时没有重复的写法就不写存储，也不记日志；存下的别名照样读回来', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [{ ...cachedTerm('有限的理性'), aliases: ['有限理性'] }, cachedTerm('边际效用')] });
  let writes = 0;
  const set = storage.set.bind(storage);
  storage.set = async (key, value) => {
    if (key === TKEY) writes += 1;
    return set(key, value);
  };
  const { analyzer, events } = setupTrace({ storage });
  const items = await analyzer.loadTerms();
  assert.deepEqual(items.map((t) => t.aliases), [['有限理性'], undefined]);
  assert.equal(writes, 0);
  assert.deepEqual(events, []);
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

test('生成清单：写入 covered（去重，只留字符串），不传参数时 covered 为空数组；不再写 chapterEnd，传了也忽略', async () => {
  const handler = ({ last }) =>
    last.includes('要点清单') ? { content: JSON.stringify({ overview: '概要', checklist: [{ point: '要点', paragraphIds: ['p0'] }] }) } : undefined;
  const a = setup({ handler });
  assert.deepEqual(await a.analyzer.generateChecklist(CH, paras(2), { chapterEnd: true, covered: ['甲', '乙', '甲', 3] }), { ok: true, error: null });
  assert.deepEqual(a.storage.map.get(SKEY).checklist, {
    overview: '概要',
    checklist: [{ point: '要点', paragraphIds: ['p0'] }],
    covered: ['甲', '乙'],
    at: 1700000000000,
  });
  assert.equal(a.storage.map.get(SKEY).messages.length, 2, '清单这一轮仍不进历史');

  const b = setup({ handler });
  await b.analyzer.generateChecklist(CH, paras(2));
  assert.deepEqual(b.storage.map.get(SKEY).checklist.covered, []);
  assert.ok(!Object.hasOwn(b.storage.map.get(SKEY).checklist, 'chapterEnd'));
  const c = setup({ handler });
  await c.analyzer.generateChecklist(CH, paras(2), { covered: 'x' });
  assert.deepEqual(c.storage.map.get(SKEY).checklist.covered, []);
});

test('重新生成清单：整个换成新的，旧数据里的 chapterEnd 不再带着', async () => {
  const handler = ({ last }) =>
    last.includes('要点清单') ? { content: JSON.stringify({ overview: '新概要', checklist: [{ point: '新要点', paragraphIds: ['p0'] }] }) } : undefined;
  const { analyzer, storage } = setup({ handler });
  await analyzer.analyzePending(CH, paras(2));
  const session = await analyzer.getSession(CH);
  session.checklist = { overview: '旧', checklist: [], covered: ['旧'], chapterEnd: true, at: 1 };
  assert.deepEqual(await analyzer.generateChecklist(CH, paras(2), { covered: ['甲', '乙'] }), { ok: true, error: null });
  assert.deepEqual(storage.map.get(SKEY).checklist, {
    overview: '新概要',
    checklist: [{ point: '新要点', paragraphIds: ['p0'] }],
    covered: ['甲', '乙'],
    at: 1700000000000,
  });
});

test('生成清单失败时不写入 covered，原来的清单保持不变', async () => {
  const { analyzer, storage } = setup({ handler: ({ last }) => (last.includes('要点清单') ? { content: 'not json' } : undefined) });
  await analyzer.analyzePending(CH, paras(2));
  const session = await analyzer.getSession(CH);
  session.checklist = { overview: '旧', checklist: [], covered: ['旧'], at: 1 };
  const r = await analyzer.generateChecklist(CH, paras(2), { covered: ['新'] });
  assert.equal(r.ok, false);
  assert.deepEqual(storage.map.get(SKEY).checklist, { overview: '旧', checklist: [], covered: ['旧'], at: 1 });
});

// ---------- 重点句按小节选（sectionTop） ----------

// 带 sectionTop 的批次返回。keys 同 validContent；sectionTop 为 undefined 时不给这个字段。
function sectionContent(ids, { keys = {}, sectionTop, omit = [] } = {}) {
  const obj = JSON.parse(validContent(ids, { keys, omit, sectionTop: null }));
  if (sectionTop !== undefined) obj.sectionTop = sectionTop;
  return JSON.stringify(obj);
}
const isSectionRequest = (last) => last.startsWith(SECTIONS_HEAD);
const sectionLines = (last) => last.split('\n').filter((l) => l.startsWith('- '));

// 两节：甲（p100、p200）被小标题结束，乙（p400、p500）是最后一节。每段 3 个单元。
function twoSections() {
  return [heading(0, '甲'), withUnits(para(1)), withUnits(para(2)), heading(3, '乙'), withUnits(para(4)), withUnits(para(5))];
}

test('小节在一批里结束：消息里列出它（在段落之后、结尾句之前），sectionTop 把对应句子改成 3 级，结果和 result key 都变，日志记 sections 和 tops', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({
      content: sectionContent(ids, {
        keys: { p100: { claim: [1], fact: [3] }, p200: { claim: [2], method: [3] } },
        sectionTop: [{ id: 'p200', n: 2 }],
      }),
    }),
  });
  await analyzer.analyzePending(CH, twoSections());
  assert.equal(client.calls.length, 1);

  // 甲被小标题结束、段落都在这一批里；乙是最后一节、还没结束，不列
  const last = client.calls[0].last;
  assert.ok(last.endsWith(`${SECTIONS_HEAD}\n- 「甲」：p100、p200\n${BATCH_TAIL}`), last);
  assert.deepEqual(sectionLines(last), ['- 「甲」：p100、p200']);
  assert.ok(last.indexOf('[p500]') < last.indexOf(SECTIONS_HEAD)); // 在段落之后

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p200.marks, [
    { n: 2, type: 'claim', level: 3 },
    { n: 3, type: 'method', level: 2 },
  ]);
  assert.deepEqual(session.results.p200.spans, [
    [209, 218, 'claim', 3],
    [218, 227, 'method', 2],
  ]);
  assert.deepEqual(session.results.p100.spans.map((sp) => sp[3]), [2, 2]); // 别的段落不变
  assert.deepEqual(storage.map.get(RKEY).p200.spans[0], [209, 218, 'claim', 3]);
  assert.deepEqual(session.sectionTops, { p100: { picks: [['p200', 2]], at: 1700000000000 } });
  const log = session.batches.at(-1);
  assert.deepEqual([log.sections, log.tops, log.ok], [1, 1, true]);
  // 消息历史里存的是带小节名单的 user 消息，下一次请求的前缀与它逐字相同
  assert.equal(session.messages[0].content, last);
});

test('批次里列出了小节、返回里却整个没有 sectionTop：不记为处理过，记一次失败，之后再列出来', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) =>
      isSectionRequest(last)
        ? { content: '{"sectionTop":[{"id":"p200","n":2}]}' }
        : { content: sectionContent(ids, { keys: { p200: { claim: [2] } } }) }, // 漏写 sectionTop
  });
  await analyzer.analyzePending(CH, twoSections());
  // 第一次是批次（列出甲），漏写后甲没有记为处理过，同一轮结束时单独请求再列一次
  assert.equal(client.calls.length, 2);
  assert.deepEqual(sectionLines(client.calls[0].last), ['- 「甲」：p100、p200']);
  assert.ok(isSectionRequest(client.calls[1].last));
  assert.deepEqual(sectionLines(client.calls[1].last), ['- 「甲」：p100、p200']);
  const session = storage.map.get(SKEY);
  assert.equal(session.sectionTopFailures.p100, 1);
  assert.deepEqual(session.sectionTops.p100.picks, [['p200', 2]]);
  assert.deepEqual(session.results.p200.spans[0][3], 3);
  const batchLog = session.batches[0];
  assert.deepEqual([batchLog.ok, batchLog.tops], [true, 0]);
  assert.ok(batchLog.error.includes('sectionTop'), batchLog.error);
});

test('批次和单独请求都没有给 sectionTop：失败次数到上限后按"没有重点"记下，不再列出', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) => (isSectionRequest(last) ? { content: '{"other":1}' } : { content: sectionContent(ids) }),
  });
  await analyzer.analyzePending(CH, twoSections());
  assert.equal(client.calls.length, 2);
  const session = storage.map.get(SKEY);
  assert.equal(session.sectionTopFailures.p100, 2);
  assert.deepEqual(session.sectionTops.p100.picks, []);
  // 再跑一轮不再列出甲
  await analyzer.analyzePending(CH, twoSections());
  assert.equal(client.calls.length, 2);
});

test('重点句要插入到前面分析过的段落，但那一段的文字在分析之后变了：不插入', async () => {
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({ content: sectionContent(ids, { keys: { p100: { claim: [1] } }, sectionTop: ids.includes('p400') ? [{ id: 'p100', n: 2 }] : [] }) }),
  });
  // 第一次只加载到甲：甲是最后一节，没有结束
  await analyzer.analyzePending(CH, [heading(0, '甲'), withUnits(para(1)), withUnits(para(2))]);
  // 第二次 p100 的文字变长了（比如后面的页加载进来），同时出现了乙，甲结束
  const longer = withUnits(para(1, { text: '第01段的文字内容，后面又加载了一些字。' }));
  await analyzer.analyzePending(CH, [heading(0, '甲'), longer, withUnits(para(2)), heading(3, '乙'), withUnits(para(4))]);
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p100.marks, [{ n: 1, type: 'claim', level: 2 }]);
  assert.deepEqual(session.sectionTops.p100.picks, []);
});

test('没有小节可列时消息和以前逐字相同：不带小节名单，日志的 sections 和 tops 为 0', async () => {
  const { analyzer, client, storage } = setup();
  await analyzer.analyzePending(CH, paras(2));
  assert.ok(!client.calls[0].last.includes(SECTIONS_HEAD));
  assert.ok(client.calls[0].last.endsWith('\n' + BATCH_TAIL));
  const log = storage.map.get(SKEY).batches.at(-1);
  assert.deepEqual([log.sections, log.tops], [0, 0]);
  assert.deepEqual(storage.map.get(SKEY).sectionTops, {});
});

test('重点句在前面批次的段落里：改的是前一批的结果，那一批的 batch 号不变', async () => {
  // 甲有三段（p100、p200、p300），每批两段：第一批 p100 和 p200，第二批 p300 和乙的 p500，第三批 p600
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2)), withUnits(para(3)), heading(4, '乙'), withUnits(para(5)), withUnits(para(6))];
  const { analyzer, client, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids }) => ({
      content: sectionContent(ids, {
        keys: { p100: { claim: [1, 2] }, p300: { claim: [1] } },
        sectionTop: idx === 1 ? [{ id: 'p100', n: 2 }, { id: 'p300', n: 1 }] : undefined,
      }),
    }),
  });
  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls[0].ids, ['p100', 'p200']);
  assert.ok(!client.calls[0].last.includes(SECTIONS_HEAD), '第一批时甲还有 p300 没有着落');
  assert.deepEqual(client.calls[1].ids, ['p300', 'p500']);
  assert.deepEqual(sectionLines(client.calls[1].last), ['- 「甲」：p100、p200、p300']);

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p100.spans, [[100, 109, 'claim', 2], [109, 118, 'claim', 3]]);
  assert.equal(session.results.p100.batch, 1);
  assert.deepEqual(session.results.p300.spans, [[300, 309, 'claim', 3]]);
  assert.equal(session.results.p300.batch, 2);
  assert.deepEqual(session.sectionTops.p100.picks, [['p100', 2], ['p300', 1]]);
  assert.deepEqual(storage.map.get(RKEY).p100.spans[1], [109, 118, 'claim', 3]);
  assert.equal(session.batches.find((b) => b.sections === 1).tops, 2);
});

test('重点句不在 marks 里：插入新的 claim 级 3 的 span，按编号排序，keyChars 同步；可跳过的段落、编号越界、没有结果的段落一律忽略，picks 只记真正标上的', async () => {
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2)), withUnits(para(3)), heading(4, '乙'), withUnits(para(5))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: JSON.stringify({
        paragraphs: [
          { id: 'p100', label: 'core', skippable: false, summary: 's', reason: '', key: { fact: [1], method: [3] } },
          { id: 'p200', label: 'filler', skippable: true, summary: 's', reason: '过渡' },
          { id: 'p300', label: 'evidence', skippable: false, summary: 's', reason: '' },
          { id: 'p500', label: 'evidence', skippable: false, summary: 's', reason: '' },
        ].filter((x) => ids.includes(x.id)),
        keyPoints: [],
        terms: [],
        sectionTop: [
          { id: 'p100', n: 2 }, // 不在 marks 里：插入
          { id: 'p200', n: 1 }, // 可跳过：丢弃（但 validate 里每节最多 2 条，所以这条占一个名额）
          { id: 'p300', n: 9 }, // 本来就是第 3 条，被每节最多 2 条丢弃
        ],
      }),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const r = storage.map.get(SKEY).results;
  assert.deepEqual(r.p100.marks, [
    { n: 1, type: 'fact', level: 2 },
    { n: 2, type: 'claim', level: 3 },
    { n: 3, type: 'method', level: 2 },
  ]);
  assert.deepEqual(r.p100.spans, [[100, 109, 'fact', 2], [109, 118, 'claim', 3], [118, 127, 'method', 2]]);
  assert.equal(r.p100.keyChars, 24); // 原来两句 16 个字，加上新插入的一句 8 个字
  assert.deepEqual(r.p200.marks, []);
  assert.deepEqual(r.p200.spans, []);
  assert.deepEqual(storage.map.get(SKEY).sectionTops.p100.picks, [['p100', 2]]);
  assert.deepEqual(storage.map.get(RKEY).p100.spans[1], [109, 118, 'claim', 3]);
});

test('sectionTop 的编号超出这一段的句子数、段落没有 units 时不插入', async () => {
  const list = [heading(0, '甲'), withUnits(para(1), 2), para(2), heading(3, '乙'), withUnits(para(4))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [{ id: 'p100', n: 5 }, { id: 'p200', n: 1 }] }) }),
  });
  await analyzer.analyzePending(CH, list);
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p100.spans, []);
  assert.deepEqual(session.results.p200.spans, []);
  assert.deepEqual(session.sectionTops.p100.picks, []);
});

test('sectionTop 里 id 不属于列出的小节的项被忽略（比如还没结束的小节里的段落）', async () => {
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [{ id: 'p500', n: 1 }, { id: 'p9999', n: 1 }] }) }),
  });
  await analyzer.analyzePending(CH, twoSections());
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.results.p500.spans, []);
  assert.deepEqual(session.sectionTops.p100.picks, []);
  assert.ok(!Object.hasOwn(session.sectionTops, 'p400'), '乙还没有结束，不记');
});

test('列出的小节模型没有给重点，也记为处理过，之后的批次不再列它', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [] }) }),
  });
  const first = twoSections();
  await analyzer.analyzePending(CH, first);
  assert.ok(client.calls[0].last.includes(SECTIONS_HEAD));
  assert.deepEqual(storage.map.get(SKEY).sectionTops, { p100: { picks: [], at: 1700000000000 } });

  // 后面又来了新的段落：甲不再列出，乙现在被新的小标题结束了，列出乙
  const more = [...first, heading(6, '丙'), withUnits(para(7))];
  await analyzer.analyzePending(CH, more);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(sectionLines(client.calls[1].last), ['- 「乙」：p400、p500']);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).sectionTops).sort(), ['p100', 'p400']);

  // 模型完全没有给 sectionTop 字段时也一样记为处理过
  const quiet = setup({ storage: mockStorage() });
  await quiet.analyzer.analyzePending(CH, twoSections());
  assert.ok(Object.hasOwn(quiet.storage.map.get(SKEY).sectionTops, 'p100'));
});

test('章节切换（includeTrailing）时已经没有待分析的段落：发一次单独的请求，追加进 messages，前缀连续，用量计入', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) =>
      isSectionRequest(last)
        ? { content: '{"sectionTop":[{"id":"p500","n":3}]}' }
        : { content: sectionContent(ids, { keys: { p500: { claim: [3] } }, sectionTop: [] }) }, // 批次里列出的甲：没有重点
  });
  const list = twoSections();
  await analyzer.analyzePending(CH, list); // 乙是最后一节，还没结束
  assert.equal(client.calls.length, 1);
  assert.ok(!Object.hasOwn(storage.map.get(SKEY).sectionTops, 'p400'));

  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 2);
  const req = client.calls[1];
  assert.deepEqual(req.ids, []); // 没有段落行
  assert.equal(req.last, `${SECTIONS_HEAD}\n- 「乙」：p400、p500\n请只输出 json：{"sectionTop":[{"id":"p……","n":1}]}`);
  // 前缀：上一次的 messages + assistant 原始内容 + 新的 user
  const prev = client.calls[0].messages;
  assert.deepEqual(req.messages.slice(0, prev.length), prev);
  assert.deepEqual(req.messages[prev.length], { role: 'assistant', content: client.raws[0] });
  assert.equal(req.messages.length, prev.length + 2);

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(session.messages[3].content, '{"sectionTop":[{"id":"p500","n":3}]}');
  assert.deepEqual(session.sectionTops.p400.picks, [['p500', 3]]);
  assert.deepEqual(session.results.p500.spans, [[518, 527, 'claim', 3]]);
  const log = session.batches.at(-1);
  assert.equal(log.kind, 'section');
  assert.deepEqual([log.sections, log.tops, log.ok, log.error, log.paragraphs, log.chars], [1, 1, true, null, 0, 0]);
  assert.equal(log.ms, 7);
  assert.deepEqual(log.usage, { promptHit: 60, promptMiss: 40, completion: 20 });
  assert.equal(session.usage.requests, 2);
  assert.equal(session.usage.promptHit, 120);

  // 再来一次：没有待处理的小节，不再发请求
  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 2);
});

test('章节读完时，这一轮还有批次的话，最后一节的名单捎带在批次里，不再单独发请求', async () => {
  const { analyzer, client } = setup({ handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [] }) }) });
  await analyzer.analyzePending(CH, twoSections(), { includeTrailing: true });
  assert.equal(client.calls.length, 1);
  assert.deepEqual(sectionLines(client.calls[0].last), ['- 「甲」：p100、p200', '- 「乙」：p400、p500']);
});

test('单独请求要求已有对话历史：没有 messages 时不发请求', async () => {
  const storage = mockStorage();
  storage.map.set(SKEY, {
    ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' }),
    results: {
      p100: { start: 100, end: 130, label: 'evidence', skippable: false, summary: 's', reason: '', marks: [], spans: [] },
      p200: { start: 200, end: 230, label: 'evidence', skippable: false, summary: 's', reason: '', marks: [], spans: [] },
    },
  });
  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, twoSections().slice(0, 4));
  assert.equal(client.calls.length, 0);
});

test('一批最多列 4 节，多出的留到这一轮最后的单独请求里；已经处理的小节不再列', async () => {
  // 7 个小节，每节一段；前 6 节被后面的小标题结束
  const list = [];
  for (let i = 0; i < 7; i++) list.push(heading(i, `节${i}`), withUnits(para(i)));
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) => (isSectionRequest(last) ? { content: '{"sectionTop":[{"id":"p400","n":1}]}' } : { content: sectionContent(ids, { sectionTop: [{ id: 'p0', n: 1 }] }) }),
  });
  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(sectionLines(client.calls[0].last), ['- 「节0」：p0', '- 「节1」：p100', '- 「节2」：p200', '- 「节3」：p300']);
  assert.deepEqual(sectionLines(client.calls[1].last), ['- 「节4」：p400', '- 「节5」：p500']);
  const session = storage.map.get(SKEY);
  assert.deepEqual(Object.keys(session.sectionTops).sort(), ['p0', 'p100', 'p200', 'p300', 'p400', 'p500']);
  assert.deepEqual(session.sectionTops.p0.picks, [['p0', 1]]);
  assert.deepEqual(session.sectionTops.p400.picks, [['p400', 1]]);
  assert.deepEqual(session.batches.map((b) => [b.kind || 'batch', b.sections, b.tops]), [['batch', 4, 1], ['section', 2, 1]]);
});

test('单独请求失败：按小节计数，不进历史；失败 2 次后按"没有重点"记下，不再重试', async () => {
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) => (isSectionRequest(last) ? { content: '{"foo":1}' } : undefined),
  });
  const list = twoSections();
  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 1);

  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 2);
  let session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTopFailures, { p400: 1 });
  assert.ok(!Object.hasOwn(session.sectionTops, 'p400'));
  assert.equal(session.messages.length, 2); // 失败的这一轮不进历史
  assert.deepEqual([session.batches.at(-1).kind, session.batches.at(-1).ok, session.batches.at(-1).tops], ['section', false, 0]);
  assert.ok(session.batches.at(-1).error.includes('sectionTop'));
  assert.equal(session.usage.requests, 2);

  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 3);
  session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTopFailures, { p400: 2 });
  assert.deepEqual(session.sectionTops, { p100: { picks: [], at: 1700000000000 }, p400: { picks: [], at: 1700000000000 } });

  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 3);
});

test('单独请求失败的各种原因都计数：空内容、非法 json、被截断；空内容先重试一次', async () => {
  for (const [bad, expected] of [
    [{ content: '  ' }, '返回内容为空'],
    [{ content: 'not json' }, '返回内容不是合法的 json'],
    [{ content: '{"sectionTop":[', finishReason: 'length' }, 'finish_reason=length'],
    [{ content: '{"sectionTop":"p1"}' }, '没有 sectionTop 数组'],
  ]) {
    const { analyzer, storage } = setup({ handler: ({ last }) => (isSectionRequest(last) ? bad : undefined) });
    const list = twoSections();
    await analyzer.analyzePending(CH, list);
    await analyzer.analyzePending(CH, list, { includeTrailing: true });
    const session = storage.map.get(SKEY);
    assert.deepEqual(session.sectionTopFailures, { p400: 1 }, expected);
    assert.ok(session.batches.at(-1).error.includes(expected), session.batches.at(-1).error);
  }
  const empty = setup({ handler: ({ last }) => (isSectionRequest(last) ? { content: '  ' } : undefined) });
  await empty.analyzer.analyzePending(CH, twoSections());
  await empty.analyzer.analyzePending(CH, twoSections(), { includeTrailing: true });
  assert.equal(empty.client.calls.length, 3); // 批次 1 次 + 单独请求 2 次（空内容重试一次）
});

test('单独请求遇到接口错误：向上返回错误，不计失败次数，不进历史，之后可以再试', async () => {
  let fail = true;
  const { analyzer, client, storage } = setup({
    handler: ({ last }) => {
      if (isSectionRequest(last)) {
        if (fail) throw new ApiError(401, 'Authentication Fails');
        return { content: '{"sectionTop":[]}' };
      }
    },
  });
  const list = twoSections();
  await analyzer.analyzePending(CH, list);
  const r = await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(r.error, '401 Authentication Fails');
  let session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTopFailures, {});
  assert.equal(session.messages.length, 2);
  const log = session.batches.at(-1);
  assert.deepEqual([log.kind, log.ok, log.sections, log.tops, log.paragraphs, log.chars], ['section', false, 1, 0, 0, 0]);

  fail = false;
  const again = await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(again.error, null);
  assert.equal(client.calls.length, 3);
  session = storage.map.get(SKEY);
  assert.ok(Object.hasOwn(session.sectionTops, 'p400'));
});

test('小节里个别段落失败次数用完后，小节随后才被小标题结束：没有待分析的段落，发单独请求', async () => {
  // p300 一直缺失，失败 2 次后永远不会分析；之后加载出下一个小标题，甲才结束
  const heads = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2)), withUnits(para(3))];
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) =>
      isSectionRequest(last)
        ? { content: '{"sectionTop":[{"id":"p100","n":1}]}' }
        : { content: sectionContent(ids, { omit: ['p300'], sectionTop: [] }) },
  });
  await analyzer.analyzePending(CH, heads);
  await analyzer.analyzePending(CH, heads);
  assert.deepEqual(storage.map.get(SKEY).failures, { p300: 2 });
  assert.equal(client.calls.length, 2);
  assert.deepEqual(storage.map.get(SKEY).sectionTops, {}); // 甲还是最后一节，没有结束

  await analyzer.analyzePending(CH, [...heads, heading(4, '乙')]);
  assert.equal(client.calls.length, 3);
  assert.equal(client.calls[2].last, `${SECTIONS_HEAD}\n- 「甲」：p100、p200、p300\n请只输出 json：{"sectionTop":[{"id":"p……","n":1}]}`);
  assert.deepEqual(storage.map.get(SKEY).sectionTops.p100.picks, [['p100', 1]]);
});

test('拆半重试时，小节按每一半重新计算：只有这一半的段落算有着落', async () => {
  // 甲（p100、p200）、乙（p400、p500）被小标题结束，丙（p700）是最后一节
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2)), heading(3, '乙'), withUnits(para(4)), withUnits(para(5)), heading(6, '丙'), withUnits(para(7))];
  const { analyzer, client, storage } = setup({
    handler: ({ idx, ids }) =>
      idx === 0
        ? { content: '{"paragraphs":[', finishReason: 'length' }
        : { content: sectionContent(ids, { sectionTop: idx === 1 ? [{ id: 'p200', n: 1 }] : [{ id: 'p400', n: 2 }] }) },
  });
  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 3);
  assert.deepEqual(sectionLines(client.calls[0].last), ['- 「甲」：p100、p200', '- 「乙」：p400、p500']);
  // 第一半 p100、p200、p400：甲整节在里面；乙的 p500 还不在，不列
  assert.deepEqual(client.calls[1].ids, ['p100', 'p200', 'p400']);
  assert.deepEqual(sectionLines(client.calls[1].last), ['- 「甲」：p100、p200']);
  // 第二半 p500、p700：乙的 p400 已有结果、p500 在这一半里，列出乙；甲已处理
  assert.deepEqual(client.calls[2].ids, ['p500', 'p700']);
  assert.deepEqual(sectionLines(client.calls[2].last), ['- 「乙」：p400、p500']);

  const session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTops.p100.picks, [['p200', 1]]);
  assert.deepEqual(session.sectionTops.p400.picks, [['p400', 2]]);
  assert.deepEqual(session.batches.map((b) => [b.ok, b.sections, b.tops]), [[false, 2, 0], [true, 1, 1], [true, 1, 1]]);
});

test('getInflightSections：请求期间是列出的小节 id，结束后为空', async () => {
  const gate = deferred();
  const { analyzer, client } = setup({
    handler: async ({ idx, last }) => {
      if (idx === 1) await gate.promise;
      if (isSectionRequest(last)) return { content: '{"sectionTop":[]}' };
    },
  });
  assert.equal(analyzer.getInflightSections(CH).size, 0);
  const list = twoSections();
  // 第一次：批次里列出了甲
  const first = analyzer.analyzePending(CH, list);
  await first;
  const second = analyzer.analyzePending(CH, list, { includeTrailing: true });
  await until(() => client.calls.length === 2);
  assert.deepEqual([...analyzer.getInflightSections(CH)], ['p400']);
  assert.equal(analyzer.isRunning(CH), true);
  gate.resolve();
  await second;
  assert.equal(analyzer.getInflightSections(CH).size, 0);
});

test('session.sectionTops 和 sectionTopFailures：新建时为空对象，存储里缺失或残缺时补默认值，清除本章缓存时一起清掉', async () => {
  assert.deepEqual(emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }).sectionTops, {});
  assert.deepEqual(emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }).sectionTopFailures, {});

  const storage = mockStorage();
  const stored = emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' });
  delete stored.sectionTops;
  delete stored.sectionTopFailures;
  storage.map.set(SKEY, stored);
  const a = setup({ storage });
  const loaded = await a.analyzer.getSession(CH);
  assert.deepEqual([loaded.sectionTops, loaded.sectionTopFailures], [{}, {}]);

  const storage2 = mockStorage();
  storage2.map.set(SKEY, {
    ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' }),
    sectionTops: { p1: { picks: [['p2', 3], ['p3'], 'x', [4, 1]], at: 5 }, p9: 'bad', p8: { at: 1 } },
    sectionTopFailures: { p1: 1, p2: -1, p3: 'x' },
  });
  const b = setup({ storage: storage2 });
  const loaded2 = await b.analyzer.getSession(CH);
  assert.deepEqual(loaded2.sectionTops, { p1: { picks: [['p2', 3]], at: 5 } });
  assert.deepEqual(loaded2.sectionTopFailures, { p1: 1 });

  // 清除本章缓存后重新分析，小节记录是新的
  const { analyzer, storage: st } = setup({ handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [] }) }) });
  await analyzer.analyzePending(CH, twoSections());
  assert.ok(Object.hasOwn(st.map.get(SKEY).sectionTops, 'p100'));
  await analyzer.clearChapter(CH);
  assert.equal(analyzer.peek(CH), null);
  assert.ok(!st.map.has(SKEY));
  assert.deepEqual((await analyzer.getSession(CH)).sectionTops, {});
});

test('按字数切开的小节：一节正文超过上限，在跨过上限的段落之后结束，可以单独选重点', async () => {
  // 每段 10 个字不会超 3000，这里用长段落：两段 2000 字，在第二段之后切开
  const long = (i) => withUnits(para(i, { text: '长'.repeat(2000) }));
  const list = [heading(0, '长节'), long(1), long(2), long(3)];
  const { analyzer, client, storage } = setup({
    maxBatchChars: 100000,
    handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [{ id: 'p200', n: 1 }] }) }),
  });
  await analyzer.analyzePending(CH, list);
  assert.deepEqual(sectionLines(client.calls[0].last), ['- 「长节」：p100、p200']);
  assert.deepEqual(storage.map.get(SKEY).sectionTops.p100.picks, [['p200', 1]]);
  assert.ok(!Object.hasOwn(storage.map.get(SKEY).sectionTops, 'p300'));
});

// ---------- 模型标成 heading 的小标题 ----------

// 把某些段落的结果改成 heading，并故意带上跳过理由、划线句等模型不该给的内容，看校验是否清掉。
function withHeadingLabel(content, ids) {
  const obj = JSON.parse(content);
  for (const item of obj.paragraphs) {
    if (!ids.includes(item.id)) continue;
    item.label = 'heading';
    item.skippable = true;
    item.summary = '决策树';
    item.reason = '标题，无正文信息';
    item.key = { claim: [1, 2], method: [3], fact: [], minor: [3] };
  }
  return JSON.stringify(obj);
}

test('模型把一段标成 heading：结果里 skippable 为 false、reason 为空、没有划线句；result key 里也一样', async () => {
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2, { text: '决策树' })), withUnits(para(3))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: withHeadingLabel(sectionContent(ids, { keys: { p100: { claim: [1] }, p300: { claim: [2] } } }), ['p200']),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const r = storage.map.get(SKEY).results;
  assert.equal(r.p200.label, 'heading');
  assert.equal(r.p200.skippable, false);
  assert.equal(r.p200.reason, '');
  assert.equal(r.p200.summary, '决策树');
  assert.deepEqual(r.p200.marks, []);
  assert.deepEqual(r.p200.spans, []);
  assert.equal(r.p200.keyChars, 0);
  // 相邻的正文段落不受影响
  assert.deepEqual(r.p300.marks, [{ n: 2, type: 'claim', level: 2 }]);
  const compact = storage.map.get(RKEY).p200;
  assert.deepEqual([compact.label, compact.skippable, compact.spans], ['heading', false, []]);
});

test('sectionTop 选在模型标成 heading 的段落上：忽略，不往标题里插入 3 级划线句', async () => {
  // 甲小节（p100、p200、p300）被小标题"乙"结束，在同一批里列出；p200 在这一批里被模型标成 heading，
  // 列小节名单时它还没有结果，所以仍在甲的 ids 里，模型把重点句选在了它上面
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2, { text: '决策树' })), withUnits(para(3)), heading(4, '乙'), withUnits(para(5))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: withHeadingLabel(
        sectionContent(ids, { keys: { p100: { claim: [1] }, p300: { claim: [2] } }, sectionTop: [{ id: 'p200', n: 2 }] }),
        ['p200'],
      ),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const session = storage.map.get(SKEY);
  assert.equal(session.results.p200.label, 'heading');
  assert.deepEqual(session.results.p200.marks, []);
  assert.deepEqual(session.results.p200.spans, []);
  assert.equal(session.results.p200.keyChars, 0);
  assert.deepEqual(storage.map.get(RKEY).p200.spans, []);
  // 这一节记为处理过，但没有标上句子
  assert.deepEqual(session.sectionTops.p100.picks, []);
  const log = session.batches.at(-1);
  assert.deepEqual([log.sections, log.tops], [1, 0]);
});

test('sectionTop 选在同一小节里的正文段落上不受影响（对照）', async () => {
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2, { text: '决策树' })), withUnits(para(3)), heading(4, '乙'), withUnits(para(5))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: withHeadingLabel(
        sectionContent(ids, { keys: { p100: { claim: [1] }, p300: { claim: [2] } }, sectionTop: [{ id: 'p300', n: 2 }] }),
        ['p200'],
      ),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTops.p100.picks, [['p300', 2]]);
  assert.deepEqual(session.results.p300.marks, [{ n: 2, type: 'claim', level: 3 }]);
});

test('批次里标出的 heading 段落是小节边界：这一轮结束时它前面的一节已经结束，单独请求选重点；后面的批次里它的文字做下一节的小标题', async () => {
  const hs = withUnits(para(2, { text: '决策树' }));
  const { analyzer, client, storage } = setup({
    handler: ({ ids, last }) =>
      isSectionRequest(last)
        ? { content: '{"sectionTop":[]}' }
        : { content: withHeadingLabel(sectionContent(ids, { sectionTop: [] }), ids.includes('p200') ? ['p200'] : []) },
  });
  // 第一轮：三段在同一批里，批次发出时没有一节结束，不列小节
  const first = [withUnits(para(1)), hs, withUnits(para(3))];
  await analyzer.analyzePending(CH, first);
  assert.ok(!client.calls[0].last.includes(SECTIONS_HEAD));
  assert.equal(storage.map.get(SKEY).results.p200.label, 'heading');
  // 写完结果之后 p200 是小节边界：p100 自成一节并且已经结束，所以紧接着单独请求了一次；p300 那一节还没结束
  assert.equal(client.calls.length, 2);
  assert.deepEqual(sectionLines(client.calls[1].last), ['- （没有小标题）：p100']);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).sectionTops), ['p100']);

  // 第二轮：来了新的小标题"乙"，p300 那一节结束了，名单里的小标题是 p200 的文字；p100 已经处理过，不再列
  await analyzer.analyzePending(CH, [...first, heading(4, '乙'), withUnits(para(5))]);
  assert.equal(client.calls.length, 3);
  assert.deepEqual(sectionLines(client.calls[2].last), ['- 「决策树」：p300']);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).sectionTops).sort(), ['p100', 'p300']);
});

// ---------- 模型标成 exercise 的练习题 ----------

// 把某些段落的结果改成 exercise，并故意带上跳过理由、划线句等模型不该给的内容，看校验是否清掉。
function withExerciseLabel(content, ids) {
  const obj = JSON.parse(content);
  for (const item of obj.paragraphs) {
    if (!ids.includes(item.id)) continue;
    item.label = 'exercise';
    item.skippable = true;
    item.summary = '第 3 题的选项';
    item.reason = '只是选项';
    item.key = { claim: [1, 2], method: [3], fact: [], minor: [3] };
  }
  return JSON.stringify(obj);
}

test('模型把一段标成 exercise：skippable 为 false、reason 为空、没有划线句；result key 里也一样；相邻正文不受影响', async () => {
  const list = [withUnits(para(1)), withUnits(para(2, { text: '2.A和B' })), withUnits(para(3))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: withExerciseLabel(sectionContent(ids, { keys: { p100: { claim: [1] }, p300: { claim: [2] } } }), ['p200']),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const r = storage.map.get(SKEY).results;
  assert.equal(r.p200.label, 'exercise');
  assert.equal(r.p200.skippable, false);
  assert.equal(r.p200.reason, '');
  assert.deepEqual(r.p200.marks, []);
  assert.deepEqual(r.p200.spans, []);
  assert.deepEqual(r.p300.marks, [{ n: 2, type: 'claim', level: 2 }]);
  const compact = storage.map.get(RKEY).p200;
  assert.deepEqual([compact.label, compact.skippable, compact.spans], ['exercise', false, []]);
});

test('模型标成 exercise 的段落照常写进结果（仍是正文），结果里没有 page、para', async () => {
  const { paragraphs } = segmentChapter([
    makePage({
      beginOffset: 0,
      pageIndex: 0,
      lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(4, 3) }],
    }),
  ]);
  const [a, b] = paragraphs;
  const { analyzer, storage } = setup({
    handler: ({ ids }) => {
      const obj = JSON.parse(validContent(ids));
      for (const item of obj.paragraphs) if (item.id === a.id) item.label = 'exercise';
      return { content: JSON.stringify(obj) };
    },
  });
  await analyzer.analyzePending(CH, paragraphs, { includeTrailing: true });
  const session = storage.map.get(SKEY);
  assert.equal(session.results[a.id].label, 'exercise');
  for (const id of [a.id, b.id]) {
    assert.ok(!Object.hasOwn(session.results[id], 'page') && !Object.hasOwn(session.results[id], 'para'));
  }
});

test('要点排除练习题：本批标成 exercise 的段落、前面批次的练习题（传给校验的 id），只出自它们的要点丢弃，混合的去掉练习题 id', async () => {
  const { analyzer, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids }) => {
      // 第一批 p0、p100：p100 是练习题；第二批 p200、p300：p200 是练习题
      const content = JSON.parse(withExerciseLabel(validContent(ids), idx === 0 ? ['p100'] : ['p200']));
      content.keyPoints =
        idx === 0
          ? [
              { point: '出自练习题', ids: ['p100'] },
              { point: '出自正文', ids: ['p0'] },
            ]
          : [
              { point: '引用前面批次的练习题', ids: ['p100'] }, // 前面批次的练习题
              { point: '本批的练习题', ids: ['p200'] },
              { point: '前面的练习题加本批正文', ids: ['p100', 'p300'] },
              { point: '没有有效 id', ids: ['p9999'] }, // 兜底到本批第一个不是练习题的段落 p300
            ];
      return { content: JSON.stringify(content) };
    },
  });
  await analyzer.analyzePending(CH, paras(4));
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.keyPoints, [
    { point: '出自正文', ids: ['p0'] },
    { point: '前面的练习题加本批正文', ids: ['p300'] },
    { point: '没有有效 id', ids: ['p300'] },
  ]);
});

test('要点排除练习题：整批都是练习题时，模型给的要点全部丢弃，不记到第一个段落上', async () => {
  const { analyzer, storage } = setup({
    handler: ({ ids }) => {
      const content = JSON.parse(validContent(ids, { label: 'exercise' }));
      content.keyPoints = [{ point: '评分说明', ids: [ids[0]] }, { point: '没有 ids' }];
      return { content: JSON.stringify(content) };
    },
  });
  await analyzer.analyzePending(CH, paras(3));
  const session = storage.map.get(SKEY);
  assert.equal(Object.keys(session.results).length, 3);
  assert.deepEqual(session.keyPoints, []);
});

test('sectionTop 选在模型标成 exercise 的段落上：忽略，不往练习题里插入 3 级划线句', async () => {
  // 甲小节（p100、p200、p300）被小标题"乙"结束，在同一批里列出；p200 在这一批里被模型标成 exercise，
  // 列小节名单时它还没有结果，所以仍在甲的 ids 里，模型把重点句选在了它上面
  const list = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2, { text: '2.A和B' })), withUnits(para(3)), heading(4, '乙'), withUnits(para(5))];
  const { analyzer, storage } = setup({
    handler: ({ ids }) => ({
      content: withExerciseLabel(
        sectionContent(ids, { keys: { p100: { claim: [1] }, p300: { claim: [2] } }, sectionTop: [{ id: 'p200', n: 2 }] }),
        ['p200'],
      ),
    }),
  });
  await analyzer.analyzePending(CH, list);
  const session = storage.map.get(SKEY);
  assert.equal(session.results.p200.label, 'exercise');
  assert.deepEqual(session.results.p200.marks, []);
  assert.deepEqual(session.results.p200.spans, []);
  assert.equal(session.results.p200.keyChars, 0);
  assert.deepEqual(storage.map.get(RKEY).p200.spans, []);
  // 这一节记为处理过，但没有标上句子
  assert.deepEqual(session.sectionTops.p100.picks, []);
  const log = session.batches.at(-1);
  assert.deepEqual([log.sections, log.tops], [1, 0]);
});

test('sectionTop 选在前面批次已经标成 exercise 的段落上：同样忽略', async () => {
  // 第一批只有 p100（练习题），第二批在"乙"出现后列出甲小节，模型选了 p100 上的句子
  const first = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2))];
  const { analyzer, storage } = setup({
    handler: ({ idx, ids }) =>
      idx === 0
        ? { content: withExerciseLabel(sectionContent(ids, { keys: { p200: { claim: [1] } } }), ['p100']) }
        : { content: sectionContent(ids, { keys: { p500: { claim: [1] } }, sectionTop: [{ id: 'p100', n: 1 }] }) },
  });
  await analyzer.analyzePending(CH, first);
  await analyzer.analyzePending(CH, [...first, heading(4, '乙'), withUnits(para(5))]);
  const session = storage.map.get(SKEY);
  assert.equal(session.results.p100.label, 'exercise');
  assert.deepEqual(session.results.p100.spans, []);
  assert.deepEqual(session.sectionTops.p100.picks, []);
});

test('最后一节全是练习题：章节切换时不发单独请求，直接按"没有重点"记下并保存', async () => {
  // 甲：p100、p200（正文）；乙：p400、p500（练习题）。第一轮甲被"乙"结束、捎带在批次里；乙是最后一节，还没结束
  const { analyzer, client, storage } = setup({
    handler: ({ ids }) => ({ content: withExerciseLabel(sectionContent(ids, { sectionTop: [] }), ['p400', 'p500']) }),
  });
  const list = twoSections();
  await analyzer.analyzePending(CH, list);
  assert.equal(client.calls.length, 1);
  assert.ok(!Object.hasOwn(storage.map.get(SKEY).sectionTops, 'p400'));

  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.equal(client.calls.length, 1); // 没有单独请求
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTops.p400.picks, []);
  assert.ok(!session.batches.some((b) => b.kind === 'section'));
});

test('全是练习题的小节结束时，不列进下一批的小节名单，直接按"没有重点"记下；正文小节照常列出（对照）', async () => {
  // 第一批：甲小节只有 p100、p200，都是练习题；第二批出现小标题"乙"，甲结束
  const first = [heading(0, '甲'), withUnits(para(1)), withUnits(para(2))];
  const { analyzer, client, storage } = setup({
    handler: ({ idx, ids }) =>
      idx === 0
        ? { content: withExerciseLabel(sectionContent(ids, { sectionTop: [] }), ['p100', 'p200']) }
        : { content: sectionContent(ids, { sectionTop: [] }) },
  });
  await analyzer.analyzePending(CH, first);
  await analyzer.analyzePending(CH, [...first, heading(4, '乙'), withUnits(para(5))]);
  assert.equal(client.calls.length, 2);
  assert.ok(!client.calls[1].last.includes(SECTIONS_HEAD));
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.sectionTops.p100.picks, []);

  // 对照：甲里有一段正文时照常列出
  const ctl = setup({
    handler: ({ idx, ids }) =>
      idx === 0
        ? { content: withExerciseLabel(sectionContent(ids, { sectionTop: [] }), ['p200']) }
        : { content: sectionContent(ids, { sectionTop: [] }) },
  });
  await ctl.analyzer.analyzePending(CH, first);
  await ctl.analyzer.analyzePending(CH, [...first, heading(4, '乙'), withUnits(para(5))]);
  assert.deepEqual(sectionLines(ctl.client.calls[1].last), ['- 「甲」：p100、p200']);
});

test('生成清单：练习题的 id 传给校验，只出自练习题的条目丢弃，混合的去掉练习题 id，最多 8 条', async () => {
  const { analyzer, storage } = setup({
    maxBatchChars: 20,
    handler: ({ idx, ids, last }) => {
      if (last.includes('要点清单')) {
        return {
          content: JSON.stringify({
            overview: '本章概要',
            checklist: [
              { point: '评分说明', paragraphIds: ['p100'] },
              { point: '混合', paragraphIds: ['p100', 'p200'] },
              ...Array.from({ length: 10 }, (_, i) => ({ point: `要点${i + 1}`, paragraphIds: ['p0'] })),
            ],
          }),
        };
      }
      return { content: idx === 0 ? withExerciseLabel(validContent(ids), ['p100']) : validContent(ids) };
    },
  });
  const r = await analyzer.generateChecklist(CH, paras(3));
  assert.deepEqual(r, { ok: true, error: null });
  const list = storage.map.get(SKEY).checklist.checklist;
  assert.equal(list.length, 8);
  assert.deepEqual(list[0], { point: '混合', paragraphIds: ['p200'] });
  assert.ok(!list.some((x) => x.point === '评分说明'));
  assert.deepEqual(list.at(-1), { point: '要点7', paragraphIds: ['p0'] });
});

// ---------- 补齐式分析：留后段落和后文参考（v0.15） ----------

// 6 段分在 3 页：A 页两段，B 页两段，C 页（最后一页）两段。页 id 只用来比较，不要求是真实格式。
function pagedParas() {
  return ['pgA', 'pgA', 'pgB', 'pgB', 'pgC', 'pgC'].map((pg, i) => para(i, { pageIds: [pg] }));
}

function idsOf(call) {
  return call.ids;
}

test('contextAfter：从这一批最后一项后面取正文和标题，不超过字数上限，标题也算字数', () => {
  const list = [para(0), para(1), heading(2, '第二节标题'), para(3), para(4)];
  const r = contextAfter(list, [list[0], list[1]], 800);
  assert.deepEqual(r.context, [
    { kind: 'heading', text: '第二节标题' },
    { kind: 'text', text: list[3].text },
    { kind: 'text', text: list[4].text },
  ]);
  assert.equal(r.chars, 5 + 10 + 10);
  // 只取第一项之后紧接着的，上限刚好用完时停下，不加省略号
  const exact = contextAfter(list, [list[0], list[1]], 15);
  assert.deepEqual(exact.context.map((c) => c.text), ['第二节标题', list[3].text]);
  assert.equal(exact.chars, 15);
  // 默认的上限是 ANALYZE.contextChars
  assert.equal(ANALYZE.contextChars, 800);
  assert.deepEqual(contextAfter(list, [list[0]]).context.length, 4);
});

test('contextAfter：放不下的那一段截成剩余字数再加省略号，之后就停；字数不含省略号', () => {
  const long = para(2, { text: chars(50) });
  const list = [para(0), para(1), long, para(3)];
  const r = contextAfter(list, [list[1]], 30);
  assert.deepEqual(r.context, [{ kind: 'text', text: chars(30) + '……' }]);
  assert.equal(r.chars, 30);
  // 前面的段落先用掉一部分，剩下的才截
  const two = contextAfter([para(0), para(1), long], [para(0)], 25);
  assert.equal(two.chars, 25);
  assert.deepEqual(two.context.map((c) => c.text), [para(1).text, chars(15) + '……']);
  // 标题放不下时也一样截
  const h = [para(0), heading(1, chars(40))];
  assert.deepEqual(contextAfter(h, [h[0]], 10).context, [{ kind: 'heading', text: chars(10) + '……' }]);
});

test('contextAfter：不把代理对（emoji）从中间切开', () => {
  const list = [para(0), para(1, { text: '😀😀😀' })];
  const r = contextAfter(list, [list[0]], 3); // 3 个 UTF-16 单元，切在第二个 emoji 中间，退回到一个 emoji
  assert.deepEqual(r.context, [{ kind: 'text', text: '😀……' }]);
  assert.equal(r.chars, 2);
  const none = contextAfter(list, [list[0]], 1); // 连一个 emoji 都放不下
  assert.deepEqual(none, { context: [], chars: 0 });
});

test('contextAfter：别的类型的段落跳过；找不到最后一项、后面没有内容、没有上限时返回空', () => {
  const list = [para(0), para(1, { kind: 'image', text: '图片说明' }), para(2, { text: '' }), para(3)];
  const r = contextAfter(list, [list[0]], 800);
  assert.deepEqual(r.context.map((c) => c.text), [list[3].text]); // image 和空文字的段落不取
  const empty = { context: [], chars: 0 };
  assert.deepEqual(contextAfter(list, [list[3]], 800), empty); // 最后一项后面没有内容
  assert.deepEqual(contextAfter(list, [para(99)], 800), empty); // 找不到
  assert.deepEqual(contextAfter(list, [], 800), empty);
  assert.deepEqual(contextAfter(list, null, 800), empty);
  assert.deepEqual(contextAfter(null, [list[0]], 800), empty);
  assert.deepEqual(contextAfter(list, [list[0]], 0), empty);
  // items 不是同一个对象时按 id 找（段落重新分段后是新对象）
  assert.deepEqual(contextAfter(list, [{ ...list[0] }], 800).context.map((c) => c.text), [list[3].text]);
});

test('holdLastPage 为 true：最后一页上的段落这一次不发送，成为这一批的后文；之后页加载进来再分析它们', async () => {
  const { analyzer, client, storage } = setup();
  const list = pagedParas();
  await analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  assert.equal(client.calls.length, 1);
  assert.deepEqual(idsOf(client.calls[0]), ['p0', 'p100', 'p200', 'p300']);
  // 后文：留后的两段，没有段落 id，在结尾句之前
  assert.ok(client.calls[0].last.endsWith(`\n${CONTEXT_HEAD}\n${list[4].text}\n${list[5].text}\n${BATCH_TAIL}`), client.calls[0].last);
  assert.ok(!client.calls[0].last.includes('[p400]'));
  const session = storage.map.get(SKEY);
  assert.deepEqual(Object.keys(session.results), ['p0', 'p100', 'p200', 'p300']);
  assert.equal(session.batches[0].contextChars, 20);
  // 后文随 user 消息进入对话历史，和发出去的逐字相同
  assert.equal(session.messages[0].content, client.calls[0].last);

  // 又加载了一页 D：C 页的段落不再是最后一页，这次发送，D 页的留后
  const more = [...list, para(6, { pageIds: ['pgD'] }), para(7, { pageIds: ['pgD'] })];
  await analyzer.analyzePending(CH, more, { holdLastPage: true, visiblePageIds: ['pgB'] });
  assert.equal(client.calls.length, 2);
  assert.deepEqual(idsOf(client.calls[1]), ['p400', 'p500']);
  assert.ok(client.calls[1].last.includes(`${CONTEXT_HEAD}\n${more[6].text}\n${more[7].text}\n`));

  // 不留后（比如后面章节的页已经加载）：最后一页上的段落发送，后面没有内容，没有后文
  await analyzer.analyzePending(CH, more, { holdLastPage: false, visiblePageIds: ['pgB'] });
  assert.equal(client.calls.length, 3);
  assert.deepEqual(idsOf(client.calls[2]), ['p600', 'p700']);
  assert.ok(!client.calls[2].last.includes(CONTEXT_HEAD));
  assert.equal(storage.map.get(SKEY).batches.at(-1).contextChars, 0);
});

test('holdLastPage 为 false、不传，或者 includeTrailing 为 true：最后一页上的段落照常发送', async () => {
  const cases = [
    {},
    { holdLastPage: false, visiblePageIds: ['pgA'] },
    { holdLastPage: true, includeTrailing: true, visiblePageIds: ['pgA'] },
  ];
  for (const opts of cases) {
    const { analyzer, client } = setup();
    await analyzer.analyzePending(CH, pagedParas(), opts);
    assert.equal(client.calls.length, 1, JSON.stringify(opts));
    assert.deepEqual(idsOf(client.calls[0]), ['p0', 'p100', 'p200', 'p300', 'p400', 'p500'], JSON.stringify(opts));
    assert.ok(!client.calls[0].last.includes(CONTEXT_HEAD), JSON.stringify(opts));
  }
});

test('最后一页同时是可见页时不留后；跨页的段落只要有一页是可见页就不留', async () => {
  const a = setup();
  await a.analyzer.analyzePending(CH, pagedParas(), { holdLastPage: true, visiblePageIds: ['pgC'] });
  assert.deepEqual(idsOf(a.client.calls[0]), ['p0', 'p100', 'p200', 'p300', 'p400', 'p500']);
  assert.ok(!a.client.calls[0].last.includes(CONTEXT_HEAD));

  // p300 跨 B、C 两页：B 页可见时它不留；只在 C 页上的 p400、p500 留后
  const list = pagedParas();
  list[3] = para(3, { pageIds: ['pgB', 'pgC'] });
  const b = setup();
  await b.analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgB'] });
  assert.deepEqual(idsOf(b.client.calls[0]), ['p0', 'p100', 'p200', 'p300']);
  assert.ok(b.client.calls[0].last.includes(`${CONTEXT_HEAD}\n${list[4].text}\n${list[5].text}\n`));

  // 没有可见页信息（不传）时，最后一页上的都留
  const c = setup();
  await c.analyzer.analyzePending(CH, pagedParas(), { holdLastPage: true });
  assert.deepEqual(idsOf(c.client.calls[0]), ['p0', 'p100', 'p200', 'p300']);
});

test('留后的段落全部不是候选（已有结果）时什么都不留；留后后没有别的候选时不发请求', async () => {
  const { analyzer, client } = setup();
  const list = pagedParas();
  // 只有最后一页上有待分析的段落，又不是可见页：全部留后，没有请求
  await analyzer.analyzePending(CH, list.slice(4), { holdLastPage: true, visiblePageIds: ['pgA'] });
  assert.equal(client.calls.length, 0);
  // 可见页换成 C，这时它们不再留后
  await analyzer.analyzePending(CH, list.slice(4), { holdLastPage: true, visiblePageIds: ['pgC'] });
  assert.equal(client.calls.length, 1);
  assert.deepEqual(idsOf(client.calls[0]), ['p400', 'p500']);
});

test('运行中再次调用合并 rerun：paragraphs 和 visiblePageIds 用最新的，includeTrailing 取或，holdLastPage 取与', async () => {
  const all = pagedParas();
  // 第一个流程只分析 A 页两段（运行中被挡住），之后排队的 rerun 用 all，按各变体的参数决定 p400、p500 留不留
  async function rerunIds(secondCalls) {
    const gate = deferred();
    const { analyzer, client } = setup({
      handler: async ({ idx }) => {
        if (idx === 0) await gate.promise;
      },
    });
    const first = analyzer.analyzePending(CH, all.slice(0, 2));
    await until(() => client.calls.length === 1);
    const queued = secondCalls.map((opts) => analyzer.analyzePending(CH, all, opts));
    gate.resolve();
    await Promise.all([first, ...queued]);
    assert.equal(client.calls.length, 2);
    return idsOf(client.calls[1]);
  }
  const held = ['p200', 'p300'];
  const everything = ['p200', 'p300', 'p400', 'p500'];
  // 都要求留后：用最新的 visiblePageIds（最后一次 A 页可见，C 页不可见，所以 C 页留后）
  assert.deepEqual(
    await rerunIds([
      { holdLastPage: true, visiblePageIds: ['pgC'] },
      { holdLastPage: true, visiblePageIds: ['pgA'] },
    ]),
    held,
  );
  // 反过来：最后一次 C 页可见，不留
  assert.deepEqual(
    await rerunIds([
      { holdLastPage: true, visiblePageIds: ['pgA'] },
      { holdLastPage: true, visiblePageIds: ['pgC'] },
    ]),
    everything,
  );
  // 任何一次传了 false 就是 false，不管先后
  assert.deepEqual(await rerunIds([{ holdLastPage: true, visiblePageIds: ['pgA'] }, { holdLastPage: false, visiblePageIds: ['pgA'] }]), everything);
  assert.deepEqual(await rerunIds([{ holdLastPage: false, visiblePageIds: ['pgA'] }, { holdLastPage: true, visiblePageIds: ['pgA'] }]), everything);
  assert.deepEqual(await rerunIds([{ holdLastPage: true, visiblePageIds: ['pgA'] }]), held);
  // includeTrailing 取或：其中一次要求最后一段也分析，这一轮就不留后
  assert.deepEqual(
    await rerunIds([
      { includeTrailing: true, holdLastPage: true, visiblePageIds: ['pgA'] },
      { holdLastPage: true, visiblePageIds: ['pgA'] },
    ]),
    everything,
  );
});

test('后文：user 消息里在段落之后、结尾句之前，标题写成 "## 标题"，没有段落 id 和句子编号', async () => {
  const list = [
    para(0, { pageIds: ['pgA'] }),
    para(1, { pageIds: ['pgA'] }),
    { ...heading(2, '第二节 起点'), pageIds: ['pgC'] },
    para(3, { pageIds: ['pgC'], text: '后面的一段话。' }),
    para(4, { pageIds: ['pgC'], text: '再后面一段。', units: [{ start: 400, end: 410, text: '再后面一段。' }] }),
  ];
  const { analyzer, client } = setup();
  await analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  assert.deepEqual(idsOf(client.calls[0]), ['p0', 'p100']);
  assert.equal(
    client.calls[0].last,
    [
      `书名：示例之书`,
      `章节：${CH}`,
      '',
      `[p0] ${list[0].text}`,
      `[p100] ${list[1].text}`,
      CONTEXT_HEAD,
      '## 第二节 起点',
      '后面的一段话。',
      '再后面一段。', // 后文不带句子编号，即使段落有 units
      // 后文里的小标题让前面的小节结束了：小节名单排在后文之后、结尾句之前
      SECTIONS_HEAD,
      '- （没有小标题）：p0、p100',
      BATCH_TAIL,
    ].join('\n'),
  );
  // 后文的行不以 [p 开头，也不含"要点清单"：mock 和日志靠它们区分请求类型
  const contextLines = client.calls[0].last.split(`${CONTEXT_HEAD}\n`)[1].split('\n');
  assert.ok(contextLines.every((l) => !l.startsWith('[p')));
  assert.ok(!client.calls[0].last.includes('要点清单'));
});

test('后文按 ANALYZE.contextChars 截断：放不下的那一段截断加省略号，日志记后文的字数', async () => {
  const long = [para(0), para(1, { text: chars(500) }), para(2, { text: chars(500, 3) }), para(3, { text: chars(500, 7) })];
  // 每段单独一批：第一批后面是第 1 段（500 字）和第 2 段的前 300 字
  const { analyzer, client, storage } = setup({ maxBatchChars: 10 });
  await analyzer.analyzePending(CH, long);
  assert.deepEqual(client.calls.map(idsOf), [['p0'], ['p100'], ['p200'], ['p300']]);
  assert.ok(client.calls[0].last.includes(`${CONTEXT_HEAD}\n${chars(500)}\n${chars(500, 3).slice(0, 300)}……\n${BATCH_TAIL}`));
  // 第二批：第 2 段全文 500 字，加第 3 段的前 300 字
  assert.ok(client.calls[1].last.includes(`${CONTEXT_HEAD}\n${chars(500, 3)}\n${chars(500, 7).slice(0, 300)}……\n`));
  // 第三批：只有第 3 段 500 字，没有超出，不加省略号
  assert.ok(client.calls[2].last.includes(`${CONTEXT_HEAD}\n${chars(500, 7)}\n${BATCH_TAIL}`));
  assert.ok(!client.calls[2].last.includes('……'));
  // 最后一批后面没有内容
  assert.ok(!client.calls[3].last.includes(CONTEXT_HEAD));
  assert.deepEqual(
    storage.map.get(SKEY).batches.map((b) => b.contextChars),
    [800, 800, 500, 0],
  );
});

test('没有后文时 user 消息和以前逐字相同', async () => {
  const { analyzer, client } = setup();
  await analyzer.analyzePending(CH, paras(3));
  assert.equal(
    client.calls[0].last,
    ['书名：示例之书', `章节：${CH}`, '', '[p0] 第00段的文字内容。', '[p100] 第01段的文字内容。', '[p200] 第02段的文字内容。', BATCH_TAIL].join('\n'),
  );
  assert.ok(!client.calls[0].last.includes(CONTEXT_HEAD));
});

test('补充轮没有后文：它们后面接的是已经分析过的段落；位置靠后的正常批次后面没有内容时也没有', async () => {
  const { analyzer, client, storage } = setup();
  const later = [para(0, { start: 1000 }), para(1, { start: 1100 }), para(2, { start: 1200 })];
  await analyzer.analyzePending(CH, later);
  const earlier = [para(0, { start: 100 }), para(1, { start: 200 })];
  const newer = [para(9, { start: 2000 })];
  await analyzer.analyzePending(CH, [...earlier, ...later, ...newer]);

  assert.equal(client.calls.length, 3);
  assert.deepEqual(idsOf(client.calls[1]), ['p100', 'p200']);
  assert.ok(client.calls[1].last.startsWith(SUPPLEMENT_NOTE));
  assert.ok(!client.calls[1].last.includes(CONTEXT_HEAD)); // 补充轮后面本来有 later 的段落，但不带
  assert.deepEqual(idsOf(client.calls[2]), ['p2000']);
  assert.ok(!client.calls[2].last.includes(CONTEXT_HEAD));
  assert.deepEqual(
    storage.map.get(SKEY).batches.map((b) => b.contextChars),
    [0, 0, 0],
  );
});

test('拆半重试：每一半各自按规则算后文，前一半的后文就是后一半的开头；日志都带 contextChars', async () => {
  const list = [para(0, { pageIds: ['pgA'] }), para(1, { pageIds: ['pgA'] }), para(2, { pageIds: ['pgC'] }), para(3, { pageIds: ['pgC'] })];
  const { analyzer, client, storage } = setup({
    handler: ({ idx }) => (idx === 0 ? { content: '{"paragraphs":[{"id":"p0"', finishReason: 'length' } : undefined),
  });
  await analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  assert.deepEqual(client.calls.map(idsOf), [['p0', 'p100'], ['p0'], ['p100']]);
  const ctx = (call) => call.last.split(`${CONTEXT_HEAD}\n`)[1].split(`\n${BATCH_TAIL}`)[0];
  assert.equal(ctx(client.calls[0]), `${list[2].text}\n${list[3].text}`);
  assert.equal(ctx(client.calls[1]), `${list[1].text}\n${list[2].text}\n${list[3].text}`); // 前一半：后一半的开头加原来的后文
  assert.equal(ctx(client.calls[2]), `${list[2].text}\n${list[3].text}`);
  const logs = storage.map.get(SKEY).batches;
  assert.deepEqual(logs.map((b) => [b.ok, b.contextChars]), [[false, 20], [true, 30], [true, 20]]);
});

test('失败的批次日志也带 contextChars：返回不是合法 json、接口错误', async () => {
  const list = [para(0, { pageIds: ['pgA'] }), para(1, { pageIds: ['pgC'] }), para(2, { pageIds: ['pgC'] })];
  const opts = { holdLastPage: true, visiblePageIds: ['pgA'] };

  const bad = setup({ handler: () => ({ content: 'not json' }) });
  await bad.analyzer.analyzePending(CH, list, opts);
  const failed = bad.storage.map.get(SKEY).batches.at(-1);
  assert.equal(failed.ok, false);
  assert.equal(failed.contextChars, 20);

  const down = setup({
    handler: () => {
      throw new ApiError(500, 'boom');
    },
  });
  const summary = await down.analyzer.analyzePending(CH, list, opts);
  assert.equal(summary.error, '500 boom');
  const apiFailed = down.storage.map.get(SKEY).batches.at(-1);
  assert.equal(apiFailed.ok, false);
  assert.equal(apiFailed.contextChars, 20);
});

test('knownTerms 只按本批正文算，后文里出现的术语不列', async () => {
  const storage = mockStorage();
  storage.map.set(TKEY, { items: [cachedTerm('后文术语'), cachedTerm('本批术语')] });
  const list = [
    para(0, { pageIds: ['pgA'], text: '这里讲本批术语。' }),
    para(1, { pageIds: ['pgC'], text: '这里讲后文术语。' }),
  ];
  const { analyzer, client } = setup({ storage });
  await analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  const last = client.calls[0].last;
  assert.ok(last.includes('后文术语。')); // 后文里有这段原文
  assert.ok(last.includes(`${KNOWN_TERMS_HEAD}本批术语\n${BATCH_TAIL}`), last);
  assert.ok(!last.includes(`${KNOWN_TERMS_HEAD}后文术语`));
  assert.ok(!last.includes('、后文术语'));
});

test('智谱格式的 usage：cached_tokens 算命中，思考的 token 记进批次日志，不进本章累计', async () => {
  const glmUsage = {
    prompt_tokens: 1000,
    completion_tokens: 900,
    prompt_tokens_details: { cached_tokens: 700 },
    completion_tokens_details: { reasoning_tokens: 800 },
  };
  const { analyzer, storage } = setup({ handler: () => ({ usage: glmUsage }) });
  await analyzer.analyzePending(CH, paras(2));
  const session = storage.map.get(SKEY);
  assert.deepEqual(session.batches.at(-1).usage, { promptHit: 700, promptMiss: 300, completion: 900, reasoning: 800 });
  assert.deepEqual(session.usage, { requests: 1, promptHit: 700, promptMiss: 300, completion: 900 });
});

test('内容为空重试时，批次日志里的思考 token 是两次请求的合计；没有思考时日志里没有 reasoning 字段', async () => {
  const thinking = { prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, completion_tokens: 100, reasoning_tokens: 100 };
  const { analyzer, storage } = setup({
    handler: ({ idx }) => (idx === 0 ? { content: '   ', usage: thinking } : { usage: { ...thinking, reasoning_tokens: 30 } }),
  });
  await analyzer.analyzePending(CH, paras(2));
  const log = storage.map.get(SKEY).batches.at(-1);
  assert.deepEqual(log.usage, { promptHit: 20, promptMiss: 40, completion: 200, reasoning: 130 });

  const plain = setup();
  await plain.analyzer.analyzePending(CH, paras(2));
  assert.ok(!Object.hasOwn(plain.storage.map.get(SKEY).batches.at(-1).usage, 'reasoning'));
});

test('client 失败时批次日志的 usage 是零，没有 reasoning 字段', async () => {
  const { analyzer, storage } = setup({
    handler: () => {
      throw new ApiError(401, 'Authentication Fails', 'http');
    },
  });
  await analyzer.analyzePending(CH, paras(2));
  const log = storage.map.get(SKEY).batches.at(-1);
  assert.equal(log.ok, false);
  assert.deepEqual(log.usage, { promptHit: 0, promptMiss: 0, completion: 0 });
});

// ---------- onTrace：每轮分析和每次请求的开始、结束通知（v0.23） ----------

// 和 setup 一样，但可以传 onTrace，并把收到的事件按顺序记下来（events）。
function setupTrace({ handler, onTrace, storage = mockStorage() } = {}) {
  const events = [];
  const client = makeClient(handler);
  const analyzer = createAnalyzer({
    bookKey: BOOK,
    bookTitle: '示例之书',
    client,
    storage,
    now: () => 1700000000000,
    getSettings: () => ({ maxBatchChars: 4000 }),
    onTrace: onTrace || ((e) => events.push(structuredClone(e))),
  });
  return { analyzer, client, storage, events };
}

const typesOf = (events) => events.map((e) => e.type);

test('onTrace：成功的一批依次收到 round-start、request-start、request-end、round-end，字段正确', async () => {
  const { analyzer, events } = setupTrace();
  const list = [para(0, { pageIds: ['pgA'] }), para(1, { pageIds: ['pgA', 'pgB'] }), para(2, { pageIds: ['pgB'] })];
  const summary = await analyzer.analyzePending(CH, list);
  assert.equal(summary.error, null);
  assert.deepEqual(typesOf(events), ['round-start', 'request-start', 'request-end', 'round-end']);

  assert.deepEqual(events[0], {
    type: 'round-start',
    chapterId: CH,
    candidates: 3,
    held: 0,
    includeTrailing: false,
    holdLastPage: false,
    supplement: 0,
    batches: 1,
  });
  assert.deepEqual(events[1], {
    type: 'request-start',
    kind: 'batch',
    chapterId: CH,
    paragraphIds: ['p0', 'p100', 'p200'],
    pageIds: ['pgA', 'pgB'], // 并集，按出现顺序去重
    chars: 30,
    contextChars: 0,
    supplement: false,
    sections: 0,
  });
  assert.deepEqual(events[2], {
    type: 'request-end',
    chapterId: CH,
    kind: 'batch',
    ms: 7,
    paragraphs: 3,
    chars: 30,
    contextChars: 0,
    usage: { promptHit: 60, promptMiss: 40, completion: 20 },
    ok: true,
    error: null,
    sections: 0,
    tops: 0,
    results: 3,
  });
  assert.deepEqual(events[3], { type: 'round-end', chapterId: CH, error: null });
});

test('onTrace：标题不算分析的段落；后文字数、小节数、重点句数写进事件；批次日志里没有 results 字段', async () => {
  const list = [heading(0, '甲'), withUnits(para(0), 2), heading(1, '乙'), withUnits(para(1), 2), withUnits(para(2), 2)];
  const { analyzer, events, storage } = setupTrace({
    handler: ({ ids }) => ({ content: sectionContent(ids, { sectionTop: [{ id: 'p0', n: 1 }] }) }),
  });
  await analyzer.analyzePending(CH, list);
  const start = events.find((e) => e.type === 'request-start');
  assert.deepEqual(start.paragraphIds, ['p0', 'p100', 'p200']);
  assert.equal(start.chars, 30);
  assert.equal(start.sections, 1); // 甲被乙的小标题结束了，这一批里列出甲
  const end = events.find((e) => e.type === 'request-end');
  assert.deepEqual([end.sections, end.tops, end.results, end.paragraphs], [1, 1, 3, 3]);
  assert.ok(!Object.hasOwn(storage.map.get(SKEY).batches[0], 'results'));
});

test('onTrace：这一批后面的后文字数、补充轮标记、留后和补充段落的数量', async () => {
  const { analyzer, events } = setupTrace();
  // 先分析靠后的一段，之后位置更靠前的是补充轮
  await analyzer.analyzePending(CH, [para(0, { start: 1000, pageIds: ['pgA'] })]);
  events.length = 0;
  const list = [
    para(1, { start: 100, pageIds: ['pgA'] }),
    para(2, { start: 200, pageIds: ['pgA'] }),
    para(0, { start: 1000, pageIds: ['pgA'] }),
    para(3, { start: 2000, pageIds: ['pgB'] }),
    para(4, { start: 2100, pageIds: ['pgC'] }), // 最后一页，又不是可见页：留后
    para(5, { start: 2200, pageIds: ['pgC'] }),
  ];
  await analyzer.analyzePending(CH, list, { holdLastPage: true, visiblePageIds: ['pgA'] });
  assert.deepEqual(events[0], {
    type: 'round-start',
    chapterId: CH,
    candidates: 3,
    held: 2,
    includeTrailing: false,
    holdLastPage: true,
    supplement: 2,
    batches: 2, // 补充轮一批，正常段落一批
  });
  const starts = events.filter((e) => e.type === 'request-start');
  assert.deepEqual(starts.map((e) => [e.supplement, e.paragraphIds, e.contextChars]), [
    [true, ['p100', 'p200'], 0], // 补充轮没有后文
    [false, ['p2000'], 20], // 留后的两段成为后文
  ]);
});

test('onTrace：client 抛错时 request-end 的 ok 为 false，round-end 带错误文字', async () => {
  const { analyzer, events } = setupTrace({
    handler: () => {
      throw new ApiError(401, 'Authentication Fails', 'http');
    },
  });
  const summary = await analyzer.analyzePending(CH, paras(2));
  assert.equal(summary.error, '401 Authentication Fails');
  assert.deepEqual(typesOf(events), ['round-start', 'request-start', 'request-end', 'round-end']);
  const end = events[2];
  assert.equal(end.ok, false);
  assert.equal(end.error, '401 Authentication Fails');
  assert.equal(end.results, 0);
  assert.equal(end.ms, 0);
  assert.deepEqual(end.usage, { promptHit: 0, promptMiss: 0, completion: 0 });
  assert.deepEqual(events[3], { type: 'round-end', chapterId: CH, error: '401 Authentication Fails' });
});

test('onTrace：输出被截断拆成两半时，每一半各发一次 request-start 和 request-end', async () => {
  const { analyzer, events } = setupTrace({
    handler: ({ idx }) => (idx === 0 ? { content: '{"paragraphs":[{"id":"p0"', finishReason: 'length' } : undefined),
  });
  await analyzer.analyzePending(CH, paras(4));
  const starts = events.filter((e) => e.type === 'request-start');
  assert.deepEqual(starts.map((e) => e.paragraphIds), [['p0', 'p100', 'p200', 'p300'], ['p0', 'p100'], ['p200', 'p300']]);
  const ends = events.filter((e) => e.type === 'request-end');
  assert.deepEqual(ends.map((e) => [e.ok, e.results]), [[false, 0], [true, 2], [true, 2]]);
  assert.ok(ends[0].error.includes('length'));
  // 一轮只有一个开始、一个结束
  assert.equal(events.filter((e) => e.type === 'round-start').length, 1);
  assert.equal(events.at(-1).type, 'round-end');
});

test('onTrace：模型漏了几段时，results 只算真正写进结果的段落', async () => {
  const { analyzer, events } = setupTrace({ handler: ({ ids }) => ({ content: validContent(ids, { omit: ['p100'] }) }) });
  await analyzer.analyzePending(CH, paras(3));
  const end = events.find((e) => e.type === 'request-end');
  assert.deepEqual([end.ok, end.results, end.paragraphs], [true, 2, 3]);
  assert.ok(end.error.includes('1 段缺失'));
});

test('onTrace：单独的小节重点请求，kind 是 section，没有段落', async () => {
  const { analyzer, events } = setupTrace({
    handler: ({ ids, last }) =>
      isSectionRequest(last)
        ? { content: '{"sectionTop":[{"id":"p500","n":3}]}' }
        : { content: sectionContent(ids, { keys: { p500: { claim: [3] } }, sectionTop: [] }) },
  });
  const list = twoSections();
  await analyzer.analyzePending(CH, list);
  events.length = 0;
  await analyzer.analyzePending(CH, list, { includeTrailing: true });
  assert.deepEqual(typesOf(events), ['round-start', 'request-start', 'request-end', 'round-end']);
  assert.deepEqual(events[0].candidates, 0);
  assert.equal(events[0].batches, 0);
  assert.equal(events[0].includeTrailing, true);
  assert.deepEqual(events[1], {
    type: 'request-start',
    kind: 'section',
    chapterId: CH,
    paragraphIds: [],
    pageIds: [],
    chars: 0,
    contextChars: 0,
    supplement: false,
    sections: 1,
  });
  assert.deepEqual([events[2].kind, events[2].ok, events[2].sections, events[2].tops, events[2].results], ['section', true, 1, 1, 0]);
});

test('onTrace：生成清单先有分析那一轮，再有 kind 为 checklist 的请求', async () => {
  const { analyzer, events } = setupTrace({
    handler: ({ last }) => {
      if (last.includes('要点清单')) {
        return { content: JSON.stringify({ overview: '概要', checklist: [{ point: '要点甲', paragraphIds: ['p0'] }] }) };
      }
      return undefined;
    },
  });
  const r = await analyzer.generateChecklist(CH, paras(2));
  assert.equal(r.ok, true);
  assert.deepEqual(typesOf(events), ['round-start', 'request-start', 'request-end', 'round-end', 'request-start', 'request-end']);
  assert.equal(events[1].kind, 'batch');
  assert.deepEqual(events[4], {
    type: 'request-start',
    kind: 'checklist',
    chapterId: CH,
    paragraphIds: [],
    pageIds: [],
    chars: 0,
    contextChars: 0,
    supplement: false,
    sections: 0,
  });
  assert.deepEqual([events[5].kind, events[5].ok, events[5].error, events[5].results], ['checklist', true, null, 0]);
});

test('onTrace：清单请求失败时 request-end 的 ok 为 false', async () => {
  const { analyzer, events } = setupTrace({ handler: ({ last }) => (last.includes('要点清单') ? { content: 'not json' } : undefined) });
  const r = await analyzer.generateChecklist(CH, paras(2));
  assert.equal(r.ok, false);
  const end = events.at(-1);
  assert.deepEqual([end.type, end.kind, end.ok], ['request-end', 'checklist', false]);
  assert.ok(end.error);
});

test('onTrace：请求进行中本章缓存被清除：request-end 说明结果丢弃，round-end 照常发出', async () => {
  const gate = deferred();
  const { analyzer, client, events } = setupTrace({
    handler: async ({ idx }) => {
      if (idx === 0) await gate.promise;
    },
  });
  const running = analyzer.analyzePending(CH, paras(2));
  await until(() => client.calls.length === 1);
  await analyzer.clearChapter(CH);
  gate.resolve();
  await running;
  assert.deepEqual(typesOf(events), ['round-start', 'request-start', 'request-end', 'round-end']);
  assert.equal(events[2].ok, false);
  assert.ok(events[2].error.includes('已被清除'));
  assert.deepEqual(events[3], { type: 'round-end', chapterId: CH, error: null });
});

test('onTrace：回调抛错不影响分析，只在控制台警告', async () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args);
  try {
    const { analyzer, storage } = setupTrace({
      onTrace: () => {
        throw new Error('回调坏了');
      },
    });
    const summary = await analyzer.analyzePending(CH, paras(3));
    assert.deepEqual(summary, { runs: 1, error: null });
    const session = storage.map.get(SKEY);
    assert.deepEqual(Object.keys(session.results), ['p0', 'p100', 'p200']);
    assert.equal(session.batches.length, 1);
    assert.ok(warns.length >= 4); // 每个事件一次
  } finally {
    console.warn = origWarn;
  }
});

test('onTrace：不传时和以前一样（结果、对话历史、批次日志）', async () => {
  const withTrace = setupTrace();
  const without = setup();
  await withTrace.analyzer.analyzePending(CH, paras(3));
  await without.analyzer.analyzePending(CH, paras(3));
  assert.deepEqual(withTrace.storage.map.get(SKEY), without.storage.map.get(SKEY));
  assert.deepEqual(withTrace.storage.map.get(RKEY), without.storage.map.get(RKEY));
});

// ---------- 碎片结果：被起点更靠前的整段结果盖住的结果（v0.25） ----------

// 存储里的一条结果，范围是 [start, end)
const storedResult = (start, end, extra = {}) => ({ start, end, label: 'evidence', skippable: false, summary: 's', reason: '', batch: 1, spans: [], ...extra });
// 存储里的 session，带上给定的结果；画线用的精简结果（RKEY）也一并放好，和真实存储一致
function storeSession(storage, results, extra = {}) {
  const s = { ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: '示例之书' }), results, ...extra };
  storage.map.set(SKEY, s);
  storage.map.set(RKEY, Object.fromEntries(Object.entries(results).map(([id, r]) => [id, { start: r.start, end: r.end, label: r.label, skippable: r.skippable, spans: [] }])));
}
const dropActions = (events) => events.filter((e) => e.type === 'action' && e.name === '清掉碎片结果');

test('coveredResults：范围被起点更靠前的结果完全盖住的才是碎片，映射到盖住它的那条；部分重叠、缺偏移的不算', () => {
  const results = {
    p100: { start: 100, end: 200 },
    p150: { start: 150, end: 200 }, // 终点相同也算盖住
    p160: { start: 160, end: 180 },
    p190: { start: 190, end: 250 }, // 起点在 p100 里面、终点在外面：部分重叠，不算
    p210: { start: 210, end: 240 }, // 被 p190 盖住：盖住它的取结束位置最靠后的那条
    p300: { start: 300, end: 330 },
    bad: { start: 'x', end: 400 },
    nil: null,
  };
  assert.deepEqual([...coveredResults(results)], [
    ['p150', 'p100'],
    ['p160', 'p100'],
    ['p210', 'p190'],
  ]);
  assert.deepEqual([...coveredResults({ p0: { start: 0, end: 30 }, p100: { start: 100, end: 130 } })], []);
  assert.equal(coveredResults(null).size, 0);
  assert.equal(coveredResults({}).size, 0);
});

test('dropCoveredResults：删掉碎片，要点和清单的出处改指向盖住它的那段并去重，选在碎片上的重点句去掉', () => {
  const session = {
    ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }),
    results: { p450: storedResult(450, 480), p470: storedResult(470, 480, { skippable: true }), p600: storedResult(600, 630) },
    keyPoints: [
      { point: '甲', ids: ['p470'] },
      { point: '乙', ids: ['p450', 'p470', 'p600'] },
    ],
    checklist: { overview: '', checklist: [{ point: '丙', paragraphIds: ['p470', 'p600'] }], covered: [], at: 1 },
    sectionTops: { p450: { picks: [['p470', 1], ['p450', 2]], at: 1 }, p600: { picks: [], at: 1 } },
  };
  assert.deepEqual(dropCoveredResults(session), ['p470']);
  assert.deepEqual(Object.keys(session.results), ['p450', 'p600']);
  assert.deepEqual(session.keyPoints, [
    { point: '甲', ids: ['p450'] },
    { point: '乙', ids: ['p450', 'p600'] },
  ]);
  assert.deepEqual(session.checklist.checklist, [{ point: '丙', paragraphIds: ['p450', 'p600'] }]);
  assert.deepEqual(session.sectionTops, { p450: { picks: [['p450', 2]], at: 1 }, p600: { picks: [], at: 1 } });
  // 没有碎片时什么也不改
  const before = structuredClone(session);
  assert.deepEqual(dropCoveredResults(session), []);
  assert.deepEqual(session, before);
});

test('selectCandidates：被起点更靠前的结果盖住的段落不再分析，免得清掉碎片之后又把它分析一遍', () => {
  const session = { ...emptySession({ bookKey: BOOK, chapterId: CH, bookTitle: 'x' }), results: { p450: storedResult(450, 480) } };
  const frag = para(4, { start: 470, end: 480 });
  const longer = para(5, { start: 475, end: 500 }); // 终点在外面：不算盖住
  const later = para(6, { start: 600 });
  assert.deepEqual(selectCandidates(session, [frag, longer, later]).map((p) => p.id), ['p475', 'p600']);
});

test('碎片结果：读入本章时清掉以前存下的碎片，写回存储（画线用的结果里也没有了），调试日志记一条', async () => {
  const storage = mockStorage();
  storeSession(storage, { p450: storedResult(450, 480), p470: storedResult(470, 480, { skippable: true }) }, { keyPoints: [{ point: '甲', ids: ['p470'] }] });
  const { analyzer, events } = setupTrace({ storage });
  const session = await analyzer.getSession(CH);
  assert.deepEqual(Object.keys(session.results), ['p450']);
  assert.deepEqual(session.keyPoints, [{ point: '甲', ids: ['p450'] }]);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).results), ['p450']);
  assert.deepEqual(Object.keys(storage.map.get(RKEY)), ['p450']);
  const actions = dropActions(events);
  assert.equal(actions.length, 1);
  assert.match(actions[0].detail, /p470/);
  // 再读一次用的是内存里的，不再清、不再记
  await analyzer.getSession(CH);
  assert.equal(dropActions(events).length, 1);
});

test('碎片结果：没有碎片时读入本章不写存储、不记日志', async () => {
  const storage = mockStorage();
  storeSession(storage, { p450: storedResult(450, 480), p600: storedResult(600, 630) });
  const before = structuredClone(storage.map.get(SKEY));
  const { analyzer, events } = setupTrace({ storage });
  await analyzer.getSession(CH);
  assert.deepEqual(storage.map.get(SKEY), before);
  assert.equal(dropActions(events).length, 0);
});

test('碎片结果：这一批的整段盖住了以前存下的碎片，写完结果一起清掉', async () => {
  const storage = mockStorage();
  storeSession(storage, { p470: storedResult(470, 480, { skippable: true }) }); // 只有页首那半截的结果
  const { analyzer, client, events } = setupTrace({ storage });
  const full = para(4, { start: 450, end: 480 }); // 前一页加载回来后，整段从 450 开始
  const summary = await analyzer.analyzePending(CH, [full]);
  assert.equal(summary.error, null);
  assert.deepEqual(client.calls.map((c) => c.ids), [['p450']]);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).results), ['p450']);
  assert.deepEqual(Object.keys(storage.map.get(RKEY)), ['p450']);
  assert.match(dropActions(events)[0].detail, /p470/);
});

test('碎片结果：整段已经有结果时，分段里还切出来的碎片不会再发请求', async () => {
  const storage = mockStorage();
  storeSession(storage, { p450: storedResult(450, 480) });
  const { analyzer, client } = setupTrace({ storage });
  const frag = para(4, { start: 470, end: 480 });
  await analyzer.analyzePending(CH, [frag], { includeTrailing: true });
  assert.equal(client.calls.length, 0);
  assert.deepEqual(Object.keys(storage.map.get(SKEY).results), ['p450']);
});

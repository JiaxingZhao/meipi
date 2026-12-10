import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DEFAULT_SETTINGS, LABEL_IDS } from '../src/lib/config.js';

// mark-select.js 是 classic script，不能 import。用 node:vm 在一个空的新环境里执行它，再取 DraMarkSelect。
// 新环境里没有 document、chrome、module，顺便保证它不碰 DOM 和 chrome。
const FILE = new URL('../src/content/mark-select.js', import.meta.url);
const source = readFileSync(FILE, 'utf8');
const sandbox = {};
runInNewContext(source, sandbox, { filename: 'mark-select.js' });
const MS = sandbox.DraMarkSelect;
const { selectSpans, measureSpans, resolveRatio } = MS;

// vm 里创建的数组和对象的原型与本环境不同，assert/strict 的 deepEqual 会因此失败，比较前先复制成本环境的对象。
const plain = (v) => structuredClone(v);

// 一个段落的结果：从 start 起长 len 个字节，spans 是 [相对段首的起点, 终点, 重要度]，类型都用 claim。
function para(start, len, spans, extra = {}) {
  return {
    start,
    end: start + len,
    label: 'evidence',
    skippable: false,
    batch: 1,
    spans: spans.map(([a, b, level]) => (level === undefined ? [start + a, start + b, 'claim'] : [start + a, start + b, 'claim', level])),
    ...extra,
  };
}
// 取出某个段落保留下来的 [起点, 终点]（相对段首），方便断言。
function kept(out, id, start) {
  return plain(out[id]).map(([a, b]) => [a - start, b - start]);
}

// ---------- 加载方式 ----------

test('mark-select.js 是 classic script：不用 import/export，只在全局放一个 DraMarkSelect', () => {
  assert.deepEqual(Object.keys(sandbox), ['DraMarkSelect']);
  assert.deepEqual(Object.keys(MS).sort(), ['DEFAULT_RATIO', 'RATIO_OPTIONS', 'measureSpans', 'resolveRatio', 'selectSpans']);
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
});

test('默认比例是 0.2，和 config.js 的默认设置一致，且在下拉框选项里；选项升序、都在 (0, 1] 内', () => {
  assert.equal(MS.DEFAULT_RATIO, 0.2);
  assert.equal(DEFAULT_SETTINGS.markRatio, MS.DEFAULT_RATIO);
  const options = plain(MS.RATIO_OPTIONS);
  assert.deepEqual(options, [0.1, 0.15, 0.2, 0.25, 0.3, 0.4]);
  assert.ok(options.includes(DEFAULT_SETTINGS.markRatio));
  for (const o of options) assert.ok(o > 0 && o <= 1, String(o));
});

// ---------- 预算和重要度 ----------

test('预算 = 比例 x 同一批所有段落的长度：只选到放得下的为止', () => {
  // 一段 100 字节，比例 0.2，预算 20；三句都是 2 级，每句 10 字节，只放得下两句，先选靠前的
  const results = { p0: para(0, 100, [[0, 10, 2], [10, 20, 2], [20, 30, 2]]) };
  const out = selectSpans(results, 0.2);
  assert.deepEqual(kept(out, 'p0', 0), [[0, 10], [10, 20]]);
  // 比例调大，选得更多；调小，选得更少（至少保留排序第一的那句）
  assert.equal(selectSpans(results, 0.3).p0.length, 3);
  assert.equal(selectSpans(results, 0.1).p0.length, 1);
});

test('3 级优先进入，但同样受预算约束，比例是硬上限', () => {
  // 预算 20：两句 3 级各 15 字节，只放得下第一句；2 级的 5 字节句紧接着还放得下
  const results = { p0: para(0, 100, [[0, 15, 3], [20, 35, 3], [40, 45, 2], [50, 60, 2]]) };
  const out = selectSpans(results, 0.2);
  assert.deepEqual(kept(out, 'p0', 0), [[0, 15], [40, 45]]);
});

test('重要度从高到低：3 级先于 2 级先于 1 级，不管出现的先后', () => {
  // 预算 10，每句 10 字节：只放得下排第一的那句
  const results = { p0: para(0, 50, [[0, 10, 1], [10, 20, 2], [20, 30, 3], [30, 40, 2]]) };
  assert.deepEqual(kept(selectSpans(results, 0.2), 'p0', 0), [[20, 30]]);
  // 去掉 3 级后轮到 2 级，2 级里先出现的先选
  const no3 = { p0: para(0, 50, [[0, 10, 1], [10, 20, 2], [30, 40, 2]]) };
  assert.deepEqual(kept(selectSpans(no3, 0.2), 'p0', 0), [[10, 20]]);
});

test('缺少重要度，或重要度不是 1、2、3 的句子按 2 级', () => {
  const results = {
    p0: {
      ...para(0, 100, []),
      spans: [
        [0, 10, 'claim', 1], // 1 级
        [10, 20, 'claim'], // 没有第四项，2 级
        [20, 30, 'claim', 7], // 未知，2 级
        [30, 40, 'claim', '3'], // 不是数字 3，2 级
        [40, 50, 'claim', 3], // 3 级
      ],
    },
  };
  // 预算 20：3 级先选；然后 2 级里先出现的 [10, 20]，放得下；[20, 30] 放不下
  assert.deepEqual(plain(selectSpans(results, 0.2).p0.map((s) => [s[0], s[1]])), [[10, 20], [40, 50]]);
});

test('每组排序第一的候选总是保留，即使超出预算；它占用的长度也从预算里扣掉', () => {
  // 预算 10，唯一的核心句 40 字节：超出预算也保留
  const long = { p0: para(0, 100, [[0, 40, 3], [50, 55, 2]]) };
  assert.deepEqual(kept(selectSpans(long, 0.1), 'p0', 0), [[0, 40]]); // 后面的 5 字节句放不下，因为预算已被占用
  // 小批次：一段 30 字节，预算 3，句子 12 字节，也至少画一句
  const small = { p0: para(0, 30, [[0, 12, 2]]) };
  assert.deepEqual(kept(selectSpans(small, 0.1), 'p0', 0), [[0, 12]]);
});

test('预算内按顺序放：放不下的跳过，继续看后面更短的', () => {
  // 预算 20。3 级 12 字节先放（用 12）；2 级 15 字节放不下（27 > 20），跳过；
  // 1 级里短的 5 字节放得下（17）；1 级 6 字节放不下（23 > 20）
  const results = { p0: para(0, 100, [[0, 12, 3], [20, 35, 2], [40, 45, 1], [50, 56, 1]]) };
  assert.deepEqual(kept(selectSpans(results, 0.2), 'p0', 0), [[0, 12], [40, 45]]);
  // 恰好用满预算也算放得下
  const exact = { p0: para(0, 100, [[0, 12, 3], [20, 28, 2]]) };
  assert.deepEqual(kept(selectSpans(exact, 0.2), 'p0', 0), [[0, 12], [20, 28]]);
});

test('刚好放得下的句子不会因为浮点误差被丢掉', () => {
  // 0.15 x 60 = 9，0.3 x 10 之类的乘积在浮点数里可能差一点点
  for (const [ratio, total] of [[0.15, 60], [0.3, 10], [0.1, 30], [0.4, 15], [0.25, 36]]) {
    const len = Math.round(ratio * total);
    const results = { p0: para(0, total, [[0, 1, 3], [2, 2 + (len - 1), 2]]) };
    assert.equal(selectSpans(results, ratio).p0.length, 2, `${ratio} x ${total}`);
  }
});

// ---------- label、长度、位置的先后 ----------

test('同一重要度下 label 的先后：core、evidence、example，其余最后', () => {
  // 五个段落各 100 字节，每段一句 10 字节的 2 级句。总长 500，比例 0.04 得预算 20：只放得下两句
  // 五个有划线候选的 label，倒过来放：repeat、filler、example、evidence、core。heading 和 exercise 没有候选划线，不在这里
  const labels = LABEL_IDS.filter((l) => l !== 'heading' && l !== 'exercise').reverse();
  const results = {};
  labels.forEach((label, i) => {
    results[`p${i}`] = para(i * 100, 100, [[0, 10, 2]], { label });
  });
  const keptLabels = (ratio) =>
    labels.filter((_, i) => selectSpans(results, ratio)[`p${i}`].length > 0);
  // 预算 20：core 和 evidence
  assert.deepEqual(keptLabels(0.04), ['evidence', 'core']);
  // 预算 30：加上 example
  assert.deepEqual(keptLabels(0.06), ['example', 'evidence', 'core']);
  // 预算 50：全部，filler 和 repeat 排在最后
  assert.deepEqual(keptLabels(0.1), labels);
  // config.js 里 LABELS 的前三个就是这个顺序
  assert.deepEqual(LABEL_IDS.slice(0, 3), ['core', 'evidence', 'example']);
  // 小标题和练习题是最后两个 label，不在排序的前三个里
  assert.deepEqual(LABEL_IDS.slice(-2), ['heading', 'exercise']);
});

test('label 缺失或未知的段落排在已知 label 之后', () => {
  const results = {
    p0: para(0, 100, [[0, 10, 2]], { label: undefined }),
    p100: para(100, 100, [[0, 10, 2]], { label: 'bogus' }),
    p200: para(200, 100, [[0, 10, 2]], { label: 'example' }),
  };
  const out = selectSpans(results, 1 / 15); // 预算 20
  assert.deepEqual([out.p0.length, out.p100.length, out.p200.length], [1, 0, 1]);
});

test('重要度优先于 label：evidence 里的 3 级先于 core 里的 2 级', () => {
  const results = {
    p0: para(0, 100, [[0, 10, 2]], { label: 'core' }),
    p100: para(100, 100, [[0, 10, 3]], { label: 'evidence' }),
  };
  const out = selectSpans(results, 0.05); // 预算 10
  assert.deepEqual([out.p0.length, out.p100.length], [0, 1]);
});

test('同一重要度和 label 下，短的句子先于长的，位置在最后才比较', () => {
  // 预算 20：长度 15 的和长度 10 的，先放 10 的，15 的放不下
  const byLen = { p0: para(0, 100, [[0, 15, 2], [20, 30, 2]]) };
  assert.deepEqual(kept(selectSpans(byLen, 0.2), 'p0', 0), [[20, 30]]);
  // 长度也相同：靠前的先选，预算 10 只放得下一句
  const byPos = { p0: para(0, 50, [[20, 30, 2], [0, 10, 2]]) };
  assert.deepEqual(kept(selectSpans(byPos, 0.2), 'p0', 0), [[0, 10]]);
  // 位置的比较是跨段落的：同一批里靠前的段落先选
  const across = {
    p0: para(0, 100, [[0, 10, 2]]),
    p100: para(100, 100, [[0, 10, 2]]),
  };
  const out = selectSpans(across, 0.05); // 预算 10
  assert.deepEqual([out.p0.length, out.p100.length], [1, 0]);
});

test('保留下来的句子保持段落里 spans 原来的先后顺序，不按选择的先后排', () => {
  const results = { p0: para(0, 100, [[0, 20, 2], [20, 30, 3], [40, 50, 2]]) };
  const out = selectSpans(results, 0.5); // 预算 50，全部放得下
  assert.deepEqual(kept(out, 'p0', 0), [[0, 20], [20, 30], [40, 50]]);
  // 保留的是原来的 span 数组（四元组原样）
  assert.deepEqual(plain(out.p0[1]), [20, 30, 'claim', 3]);
});

// ---------- 分组 ----------

test('按 batch 分组，每组单独算预算，两批互不影响', () => {
  // 第 1 批：一段 100 字节，三句 2 级各 20 字节，预算 20 只保留第一句
  // 第 2 批：一段 100 字节，一句 3 级 50 字节，超预算但是排序第一，保留
  const b1 = { p0: para(0, 100, [[0, 20, 2], [20, 40, 2], [40, 60, 2]], { batch: 1 }) };
  const b2 = { p100: para(100, 100, [[0, 50, 3]], { batch: 2 }) };
  const alone = selectSpans(b1, 0.2);
  const both = selectSpans({ ...b1, ...b2 }, 0.2);
  assert.deepEqual(plain(both.p0), plain(alone.p0));
  assert.deepEqual(kept(both, 'p0', 0), [[0, 20]]);
  assert.deepEqual(kept(both, 'p100', 100), [[0, 50]]);
  // 如果当成一批：总长 200，预算 40，3 级的 50 字节句先选，p0 的 2 级句放不下，结果就不一样了
  const merged = selectSpans({ p0: { ...b1.p0, batch: 1 }, p100: { ...b2.p100, batch: 1 } }, 0.2);
  assert.deepEqual(plain(merged.p0), []);
});

test('同一批里多个段落共用一个预算', () => {
  // 两段各 50 字节，总长 100，预算 20；每段一句 10 字节的 2 级句，再各有一句 15 字节
  const results = {
    p0: para(0, 50, [[0, 10, 2], [20, 35, 2]]),
    p50: para(50, 50, [[0, 10, 2], [20, 35, 2]]),
  };
  const out = selectSpans(results, 0.2);
  // 先放两个 10 字节句（用满 20），15 字节句都放不下
  assert.deepEqual(kept(out, 'p0', 0), [[0, 10]]);
  assert.deepEqual(kept(out, 'p50', 50), [[0, 10]]);
});

test('没有 batch 字段的结果（旧结果）合成一组，比例对它们同样起作用', () => {
  const results = {
    p0: para(0, 100, [[0, 30, 2]], { batch: undefined }),
    p100: para(100, 100, [[0, 30, 2]], { batch: undefined }),
    p200: para(200, 100, [[0, 30, 2]], { batch: undefined }),
  };
  for (const r of Object.values(results)) delete r.batch;
  // 合在一起预算是 0.2 x 300 = 60：第一个候选总是保留，第二个放得下，第三个放不下
  const out = selectSpans(results, 0.2);
  assert.equal(out.p0.length + out.p100.length + out.p200.length, 2);
  // batch 不是有限数的也当成没有
  results.p0.batch = 'x';
  results.p100.batch = null;
  const out2 = selectSpans(results, 0.2);
  assert.equal(out2.p0.length + out2.p100.length + out2.p200.length, 2);
  // 有批号的结果不和它们混在一起
  results.p200.batch = 7;
  const out3 = selectSpans(results, 0.2); // 旧结果两段预算 40，只保留第一个；第 7 批单独保留它的第一个
  assert.equal(out3.p0.length + out3.p100.length, 1);
  assert.equal(out3.p200.length, 1);
});

test('batch 为 0 或负数也是有效的批号', () => {
  const results = {
    p0: para(0, 100, [[0, 30, 2]], { batch: 0 }),
    p100: para(100, 100, [[0, 30, 2]], { batch: 0 }),
  };
  const out = selectSpans(results, 0.2); // 同一批：总长 200，预算 40，只放得下一句
  assert.deepEqual([out.p0.length, out.p100.length], [1, 0]);
});

// ---------- 比例 ----------

test('resolveRatio：不是有限数，或者不在 (0, 1] 内时按默认比例 0.2', () => {
  for (const bad of [0, -0.1, 1.01, 2, NaN, Infinity, -Infinity, '0.3', null, undefined, {}, [], true]) {
    assert.equal(resolveRatio(bad), 0.2, String(bad));
  }
  for (const ok of [0.01, 0.1, 0.35, 1]) assert.equal(resolveRatio(ok), ok);
});

test('比例非法时 selectSpans 的结果与 0.2 完全一样；比例为 1 时预算等于全部长度', () => {
  const results = { p0: para(0, 100, [[0, 10, 2], [10, 20, 2], [20, 30, 2], [30, 40, 2]]) };
  const base = plain(selectSpans(results, 0.2));
  for (const bad of [0, -1, 1.5, NaN, Infinity, '0.5', null, undefined]) {
    assert.deepEqual(plain(selectSpans(results, bad)), base, String(bad));
  }
  assert.equal(base.p0.length, 2);
  assert.equal(selectSpans(results, 1).p0.length, 4);
});

// ---------- 空输入和边界 ----------

test('没有 spans、spans 不是数组、结果为空、输入不是对象时不报错', () => {
  assert.deepEqual(plain(selectSpans({}, 0.2)), {});
  for (const bad of [null, undefined, 3, 'abc']) assert.deepEqual(plain(selectSpans(bad, 0.2)), {}, String(bad));
  const out = selectSpans(
    {
      p0: { start: 0, end: 100, label: 'core', skippable: false, batch: 1 }, // 没有 spans
      p1: { start: 100, end: 200, label: 'core', skippable: false, batch: 1, spans: 'abc' },
      p2: { start: 200, end: 300, label: 'core', skippable: false, batch: 1, spans: [] },
      p3: null,
      p4: 'x',
    },
    0.2,
  );
  assert.deepEqual(plain(out), { p0: [], p1: [], p2: [] });
});

test('可跳过的段落没有候选，但它的长度算进分母', () => {
  // 批里有一个 100 字节的可跳过段落和一个 100 字节的普通段落，总长 200，预算 40：10 和 30 字节的句子都放得下
  const results = {
    p0: para(0, 100, [[0, 50, 3]], { skippable: true }), // 给了 spans 也不选
    p100: para(100, 100, [[0, 30, 2], [40, 50, 2]]),
  };
  const out = selectSpans(results, 0.2);
  assert.deepEqual(plain(out.p0), []);
  assert.deepEqual(kept(out, 'p100', 100), [[0, 30], [40, 50]]);
  // 只有可跳过段落的批没有任何划线
  assert.deepEqual(plain(selectSpans({ p0: results.p0 }, 0.2)), { p0: [] });
  // 只有 skippable 严格等于 true 才算可跳过
  const notBool = { ...results.p0, skippable: 'true' };
  assert.equal(selectSpans({ p0: notBool }, 0.2).p0.length, 1);
});

test('畸形的 span 被忽略：不是数组、起止不是有限数、长度不为正', () => {
  const results = {
    p0: {
      start: 0,
      end: 100,
      label: 'evidence',
      skippable: false,
      batch: 1,
      spans: ['x', null, 5, [1], [NaN, 5], [5, Infinity], [5, 5], [9, 3], ['0', '10'], [0, 10, 'claim', 2]],
    },
  };
  assert.deepEqual(plain(selectSpans(results, 0.5).p0), [[0, 10, 'claim', 2]]);
});

test('段落的 start、end 缺失或不合法时长度按 0 算，不影响别的段落，不报错', () => {
  const results = {
    p0: { start: 'x', end: undefined, label: 'core', skippable: false, batch: 1, spans: [[0, 10, 'claim', 2]] },
    p100: para(100, 100, [[0, 10, 2]]),
  };
  const out = selectSpans(results, 0.2); // 总长 100，预算 20，两句都放得下
  assert.deepEqual([out.p0.length, out.p100.length], [1, 1]);
});

test('selectSpans 不修改输入', () => {
  const results = { p0: para(0, 100, [[0, 20, 2], [20, 30, 3]]), p100: para(100, 100, [[0, 10, 1]], { batch: 2 }) };
  const copy = plain(results);
  selectSpans(results, 0.2);
  assert.deepEqual(plain(results), copy);
});

test('label 为 heading 的结果（模型认出来的小标题）不计入预算的分母，也不选句，但结果里仍有它的空数组', () => {
  const body = () => para(0, 100, [[0, 10, 2], [20, 30, 2]]);
  const title = (extra = {}) => ({ start: 100, end: 200, label: 'heading', skippable: false, batch: 1, spans: [], ...extra });
  // 标题 100 字节如果算进分母，总长 200，比例 0.1 的预算是 20，正文两句都保留；不算的话预算是 10，只保留第一句
  const out = selectSpans({ p0: body(), p100: title() }, 0.1);
  assert.deepEqual(kept(out, 'p0', 0), [[0, 10]]);
  assert.deepEqual(plain(out.p100), []);
  assert.deepEqual(plain(selectSpans({ p0: body() }, 0.1)), plain({ p0: out.p0 }));
  // 对照：同样长度的可跳过段落（filler）要算进分母
  const filler = { ...title(), label: 'filler', skippable: true };
  assert.deepEqual(kept(selectSpans({ p0: body(), p100: filler }, 0.1), 'p0', 0), [[0, 10], [20, 30]]);
  // 标题在另一批里、或者没有 batch 字段，同样不算
  assert.deepEqual(kept(selectSpans({ p0: body(), p100: title({ batch: 2 }) }, 0.1), 'p0', 0), [[0, 10]]);
  assert.deepEqual(kept(selectSpans({ p0: body(), p100: title({ batch: undefined }) }, 0.1), 'p0', 0), [[0, 10]]);
  // 标题里就算有残留的 spans（正常情况下校验已经清空）也不会被选出来
  const odd = selectSpans({ p0: body(), p100: title({ spans: [[100, 110, 'claim', 3]] }) }, 0.5);
  assert.deepEqual(plain(odd.p100), []);
  assert.deepEqual(kept(odd, 'p0', 0), [[0, 10], [20, 30]]);
  // 只有标题的批没有任何划线，不报错
  assert.deepEqual(plain(selectSpans({ p100: title() }, 0.2)), { p100: [] });
});

test('label 为 exercise 的结果（练习题）同小标题：不计入预算的分母，也不选句，结果里仍有它的空数组', () => {
  const body = () => para(0, 100, [[0, 10, 2], [20, 30, 2]]);
  const drill = (extra = {}) => ({ start: 100, end: 200, label: 'exercise', skippable: false, batch: 1, spans: [], ...extra });
  // 练习题 100 字节如果算进分母，总长 200，比例 0.1 的预算是 20，正文两句都保留；不算的话预算是 10，只保留第一句
  const out = selectSpans({ p0: body(), p100: drill() }, 0.1);
  assert.deepEqual(kept(out, 'p0', 0), [[0, 10]]);
  assert.deepEqual(plain(out.p100), []);
  assert.deepEqual(plain(selectSpans({ p0: body() }, 0.1)), plain({ p0: out.p0 }));
  // 练习题在另一批里、或者没有 batch 字段，同样不算
  assert.deepEqual(kept(selectSpans({ p0: body(), p100: drill({ batch: 2 }) }, 0.1), 'p0', 0), [[0, 10]]);
  assert.deepEqual(kept(selectSpans({ p0: body(), p100: drill({ batch: undefined }) }, 0.1), 'p0', 0), [[0, 10]]);
  // 练习题里就算有残留的 spans 也不会被选出来
  const odd = selectSpans({ p0: body(), p100: drill({ spans: [[100, 110, 'claim', 3]] }) }, 0.5);
  assert.deepEqual(plain(odd.p100), []);
  assert.deepEqual(kept(odd, 'p0', 0), [[0, 10], [20, 30]]);
  // 小标题和练习题同时存在时都不算：总长仍是正文的 100
  const both = selectSpans({ p0: body(), p100: drill(), p200: { ...drill(), start: 200, end: 300, label: 'heading' } }, 0.1);
  assert.deepEqual(kept(both, 'p0', 0), [[0, 10]]);
  // 只有练习题的批没有任何划线，不报错
  assert.deepEqual(plain(selectSpans({ p100: drill() }, 0.2)), { p100: [] });
});

// ---------- measureSpans ----------

test('measureSpans：保留的划线字节数除以全部段落的字节数（含可跳过的），按字节算', () => {
  const results = {
    p0: para(0, 100, [[0, 10, 2], [10, 20, 2], [20, 30, 2]]),
    p100: para(100, 100, [[0, 40, 3]], { skippable: true }),
  };
  const selected = selectSpans(results, 0.2); // 总长 200，预算 40，p0 里三句都放得下 -> 保留 30 字节
  const m = measureSpans(results, selected);
  assert.deepEqual(plain(m), { spanBytes: 30, totalBytes: 200, ratio: 0.15 });
  // 选出来的占比不超过比例（排序第一的候选超预算的例外除外）
  assert.ok(m.ratio <= 0.2);
});

test('measureSpans：label 为 heading 的结果不计入正文总量', () => {
  const results = {
    p0: para(0, 100, [[0, 10, 2]]),
    p100: { start: 100, end: 200, label: 'heading', skippable: false, batch: 1, spans: [] },
  };
  const selected = selectSpans(results, 0.2);
  assert.deepEqual(plain(measureSpans(results, selected)), { spanBytes: 10, totalBytes: 100, ratio: 0.1 });
  // 只有标题时总量为 0，占比是 null
  assert.deepEqual(plain(measureSpans({ p100: results.p100 }, {})), { spanBytes: 0, totalBytes: 0, ratio: null });
});

test('measureSpans：label 为 exercise 的结果不计入正文总量', () => {
  const results = {
    p0: para(0, 100, [[0, 10, 2]]),
    p100: { start: 100, end: 200, label: 'exercise', skippable: false, batch: 1, spans: [] },
  };
  const selected = selectSpans(results, 0.2);
  assert.deepEqual(plain(measureSpans(results, selected)), { spanBytes: 10, totalBytes: 100, ratio: 0.1 });
  assert.deepEqual(plain(measureSpans({ p100: results.p100 }, {})), { spanBytes: 0, totalBytes: 0, ratio: null });
});

test('measureSpans：没有结果或总长为 0 时占比是 null，不报错', () => {
  assert.deepEqual(plain(measureSpans({}, {})), { spanBytes: 0, totalBytes: 0, ratio: null });
  for (const bad of [null, undefined]) assert.deepEqual(plain(measureSpans(bad, bad)), { spanBytes: 0, totalBytes: 0, ratio: null });
  const results = { p0: para(0, 100, [[0, 10, 2]]), p1: null };
  assert.deepEqual(plain(measureSpans(results, undefined)), { spanBytes: 0, totalBytes: 100, ratio: 0 });
  assert.deepEqual(plain(measureSpans(results, { p0: 'x' })), { spanBytes: 0, totalBytes: 100, ratio: 0 });
});

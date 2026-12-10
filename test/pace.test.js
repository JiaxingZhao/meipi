import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { PACE as CONFIG_PACE, STORAGE_PREFIX, paceKey } from '../src/lib/config.js';

// pace-core.js 是 classic script，不能 import。用 node:vm 在一个空的新环境里执行它，再取 DraPace。
// 新环境里没有 document、chrome、module，顺便保证它不碰 DOM 和 chrome。
const FILE = new URL('../src/content/pace-core.js', import.meta.url);
const source = readFileSync(FILE, 'utf8');
const sandbox = {};
runInNewContext(source, sandbox, { filename: 'pace-core.js' });
const { createPaceTracker, formatPace, PACE } = sandbox.DraPace;

// vm 里创建的数组和对象的原型与本环境不同，assert/strict 的 deepEqual 会因此失败，
// 比较前先用 structuredClone 复制成本环境的对象。
const plain = (v) => structuredClone(v);

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} 应约等于 ${expected}`);

// 假时钟加追踪器。tick(秒) 让时间前进。
function setup(saved) {
  let t = 1_000_000;
  let n = 0;
  return {
    tracker: createPaceTracker({ now: () => t, saved }),
    tick: (sec) => {
      t += sec * 1000;
    },
    next: () => `P${n++}`, // 一个从没出现过的页块 id
  };
}

// 看一屏：view 之后停留 sec 秒。这一屏要到下一次 view 时才结算。
function show(env, ids, pct, sec = 0) {
  env.tracker.view(Array.isArray(ids) ? ids : [ids], pct);
  env.tick(sec);
}

// 依次看若干个全新的单页屏，每屏停留 durations 里的秒数，最后再翻一屏（时长 0）把最后一屏结算掉。
function feed(env, durations, pct = null) {
  for (const d of durations) show(env, env.next(), pct, d);
  show(env, env.next(), pct, 0);
}

const samplesOf = (env) => plain(env.tracker.saved().samples);
const totalsOf = (env) => {
  const s = env.tracker.saved();
  return [s.screens, s.pct];
};

// ---------- 常量和加载方式 ----------

test('PACE 的默认阈值，config.js 里的参考副本与它一致', () => {
  assert.deepEqual(plain(PACE), {
    minSecPerScreen: 3,
    maxSecPerScreen: 600,
    maxSamples: 30,
    minSamples: 3,
    maxPctStep: 3,
    minPct: 2,
  });
  assert.deepEqual(CONFIG_PACE, plain(PACE));
});

test('pace-core.js 是 classic script：不用 import/export，只在全局放一个 DraPace', () => {
  assert.deepEqual(Object.keys(sandbox), ['DraPace']);
  assert.deepEqual(Object.keys(sandbox.DraPace).sort(), ['PACE', 'createPaceTracker', 'formatPace']);
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
});

test('paceKey：以存储前缀开头，后面是书 key', () => {
  assert.equal(STORAGE_PREFIX, 'dra:v1:');
  assert.equal(paceKey('abc123'), 'dra:v1:pace:abc123');
  assert.equal(paceKey('/ebook/reader'), 'dra:v1:pace:/ebook/reader');
});

// ---------- 阅读速度 ----------

test('少于 3 个样本时速度为 null，满 3 个后取中位数（偶数个取中间两个的平均）', () => {
  const two = setup();
  feed(two, [60, 120]);
  assert.equal(two.tracker.summary(50).minPerScreen, null);

  const three = setup();
  feed(three, [60, 120, 90]);
  assert.equal(three.tracker.summary(50).minPerScreen, 90 / 60);

  const four = setup();
  feed(four, [60, 120, 90, 30]);
  assert.equal(four.tracker.summary(50).minPerScreen, 75 / 60);
});

test('样本只保留最近 30 个', () => {
  const env = setup();
  feed(env, Array.from({ length: 40 }, (_, i) => 10 + i)); // 10..49 秒
  assert.deepEqual(samplesOf(env), Array.from({ length: 30 }, (_, i) => 20 + i)); // 只剩 20..49
  near(env.tracker.summary(50).minPerScreen, 34.5 / 60);
});

test('小于 3 秒、大于 600 秒的屏不计入速度样本；刚好 3 秒和 600 秒计入', () => {
  const env = setup();
  feed(env, [2, 60, 601, 60, 60, 3, 600, 2.9]);
  assert.deepEqual(samplesOf(env), [60, 60, 60, 3, 600]);
});

test('隐藏期间的时间不计入', () => {
  const env = setup();
  show(env, 'a', null, 10);
  env.tracker.setHidden(true);
  env.tick(500); // 切到别的标签页
  env.tracker.setHidden(false);
  env.tick(20);
  show(env, 'b', null, 15);
  show(env, 'c', null, 0);
  assert.deepEqual(samplesOf(env), [30, 15]);
});

test('重复设置同一个可见性没有效果', () => {
  const env = setup();
  show(env, 'a', null, 10);
  env.tracker.setHidden(true);
  env.tracker.setHidden(true);
  env.tick(100);
  env.tracker.setHidden(false);
  env.tick(5);
  env.tracker.setHidden(false); // 重复的 false 不能把计时起点重置到现在
  env.tick(5);
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), [20]);
});

test('标签页隐藏时翻到的新屏，要等恢复可见后才开始计时', () => {
  const env = setup();
  env.tracker.setHidden(true);
  show(env, 'a', null, 100);
  env.tracker.setHidden(false);
  env.tick(15);
  show(env, 'b', null, 5); // a 只有恢复可见后的 15 秒
  show(env, 'c', null, 0);
  assert.deepEqual(samplesOf(env), [15, 5]);
});

test('setHidden(true, at)：暂停在过去的时间点，之后那段不计入', () => {
  const env = setup();
  const t0 = 1_000_000;
  show(env, 'a', null, 0);
  env.tick(100); // 心跳停了：电脑休眠，现在才发现
  env.tracker.setHidden(true, t0 + 10_000); // 回溯到最后一次心跳
  env.tracker.setHidden(false); // 从现在恢复
  env.tick(7);
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), [17]); // 休眠前 10 秒加恢复后 7 秒
});

test('setHidden(false, at)：从 at 开始计', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tracker.setHidden(true);
  show(env, 'a', null, 50); // 暂停期间翻到新屏，不计时
  env.tracker.setHidden(false, t0 + 30_000); // 恢复发生在过去的 30 秒时（此时时钟已到 50 秒）
  env.tick(5); // 时钟 55 秒
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), [25]); // 从 30 秒算到 55 秒
});

test('at 早于这一屏的开始时间时，加 0，不出现负数', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tick(20);
  show(env, 'a', null, 10); // 这一屏从 t0 + 20 秒开始
  env.tracker.setHidden(true, t0 + 5_000); // 比这一屏的开始还早
  env.tracker.setHidden(false, t0 + 40_000);
  env.tick(4); // 时钟 t0 + 34 秒，比恢复点早，累计按 0 处理
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), []); // 累计 0 秒（不是负数），低于 3 秒的下限，不进样本
});

test('at 缺省或不是有限数字时用当前时间', () => {
  const env = setup();
  show(env, 'a', null, 10);
  env.tracker.setHidden(true, undefined);
  env.tick(100);
  env.tracker.setHidden(false, NaN);
  env.tick(5);
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), [15]);
});

test('同一个值重复设置时，带不带 at 都没有效果', () => {
  const env = setup();
  const t0 = 1_000_000;
  show(env, 'a', null, 10);
  env.tracker.setHidden(false, t0 + 8_000); // 已经是计时状态，不能把起点挪到 at
  env.tick(5);
  show(env, 'b', null, 0);
  assert.deepEqual(samplesOf(env), [15]);
});

// ---------- 页（屏）的口径 ----------

test('双页并排的一屏只算 1 屏，也只产生 1 个速度样本', () => {
  const env = setup();
  show(env, ['a', 'b'], 10, 20);
  show(env, ['c', 'd'], 11, 20);
  show(env, ['e', 'f'], 11, 20);
  show(env, ['g', 'h'], 12, 20);
  assert.deepEqual(samplesOf(env), [20, 20, 20]); // ab、cd、ef 各一个
  assert.deepEqual(totalsOf(env), [2, 1]); // cd、ef 两屏对应一次 +1，不是 4
});

test('页块集合的顺序不同、内容相同，算同一屏，不拆成两屏', () => {
  const env = setup();
  show(env, ['a', 'b'], null, 10);
  show(env, ['b', 'a'], null, 10);
  show(env, 'c', null, 0);
  assert.deepEqual(samplesOf(env), [20]);
});

test('回看的屏（页块都已出现过）不计入速度样本；屏里只要有一个新页块就算新屏', () => {
  const env = setup();
  show(env, ['a', 'b'], null, 20); // 新
  show(env, ['b', 'c'], null, 20); // c 是新的，所以是新屏
  show(env, ['a', 'b'], null, 20); // 回看
  show(env, ['b', 'c'], null, 20); // 回看
  show(env, ['c', 'd'], null, 20); // d 是新的
  show(env, 'e', null, 0);
  assert.deepEqual(samplesOf(env), [20, 20, 20]);
});

test('view 传空数组或不是数组时什么都不做', () => {
  const env = setup();
  env.tracker.view([], 10);
  env.tracker.view(null, 10);
  env.tracker.view(undefined, 10);
  assert.deepEqual(plain(env.tracker.saved()), { samples: [], screens: 0, pct: 0 });
  // 没有留下半截状态：之后的第一屏仍然正常计时
  show(env, 'a', 10, 30);
  show(env, 'b', 10, 0);
  assert.deepEqual(samplesOf(env), [30]);
});

// ---------- 每 1% 对应多少屏 ----------

// 每 1% 是 3 屏的场景。屏 s3、s5 的时长在速度样本范围之外，但仍然计入屏数。
function readThreePerPct(env) {
  show(env, 's1', 10, 60);
  show(env, 's2', 10, 60);
  show(env, 's3', 11, 2); // 第一次跳变，只定起点
  show(env, 's4', 11, 60);
  show(env, 's5', 11, 601);
  show(env, 's6', 12, 60); // 第二次跳变：s3、s4、s5 共 3 屏对应 +1
  show(env, 's7', 12, 60);
  show(env, 's8', 12, 60);
  show(env, 's9', 13, 0); // 第三次跳变：s6、s7、s8 共 3 屏对应 +1
}

test('加载后的第一次跳变只定起点，不计数；之后每次跳变把这一段的屏数和增量计入', () => {
  const env = setup();
  show(env, 's1', 10, 60);
  show(env, 's2', 10, 60);
  assert.deepEqual(totalsOf(env), [0, 0]);
  show(env, 's3', 11, 2);
  assert.deepEqual(totalsOf(env), [0, 0]); // s1、s2 在起点之前，不计
  show(env, 's4', 11, 60);
  show(env, 's5', 11, 601);
  show(env, 's6', 12, 60);
  assert.deepEqual(totalsOf(env), [3, 1]);
  show(env, 's7', 12, 60);
  show(env, 's8', 12, 60);
  show(env, 's9', 13, 0);
  assert.deepEqual(totalsOf(env), [6, 2]);
});

test('时长在速度样本范围之外的屏，照样计入每 1% 的屏数', () => {
  const env = setup();
  readThreePerPct(env);
  // 样本里没有 s3（2 秒）和 s5（601 秒），但它们在屏数里：每 1% 是 3 屏，不是 2 屏
  assert.deepEqual(samplesOf(env), [60, 60, 60, 60, 60, 60]);
  assert.deepEqual(totalsOf(env), [6, 2]);
});

test('剩余时间 = (100 - 百分比) x 每 1% 屏数 x 每屏分钟数 / 60', () => {
  const env = setup();
  readThreePerPct(env);
  const s = env.tracker.summary(13);
  assert.equal(s.minPerScreen, 1);
  near(s.remainingHours, (87 * 3 * 1) / 60);
});

test('累计的百分比增量少于 2 时，有速度也不显示剩余时间', () => {
  const env = setup();
  show(env, 's1', 10, 60);
  show(env, 's2', 10, 60);
  show(env, 's3', 11, 60);
  show(env, 's4', 11, 60);
  show(env, 's5', 11, 60);
  show(env, 's6', 12, 60); // 累计 +1
  assert.deepEqual(totalsOf(env), [3, 1]);
  const s = env.tracker.summary(12);
  assert.equal(s.minPerScreen, 1);
  assert.equal(s.remainingHours, null);
});

test('跳读：一次增加超过 3 或者变小，起点作废，要等下一次跳变重新定起点', () => {
  const env = setup();
  show(env, 's1', 10, 10);
  show(env, 's2', 11, 10); // 起点
  show(env, 's3', 11, 10);
  show(env, 's4', 12, 10); // 计入
  assert.deepEqual(totalsOf(env), [2, 1]);

  show(env, 's5', 16, 10); // +4，跳读
  show(env, 's6', 16, 10);
  assert.deepEqual(totalsOf(env), [2, 1]);
  show(env, 's7', 17, 10); // 重新定起点，不计数
  assert.deepEqual(totalsOf(env), [2, 1]);
  show(env, 's8', 17, 10);
  show(env, 's9', 18, 10); // s7、s8 两屏对应 +1
  assert.deepEqual(totalsOf(env), [4, 2]);

  show(env, 's10', 15, 10); // 变小，跳读
  assert.deepEqual(totalsOf(env), [4, 2]);
  show(env, 's11', 16, 10); // 重新定起点
  show(env, 's12', 16, 10);
  show(env, 's13', 17, 10); // s11、s12 两屏对应 +1
  assert.deepEqual(totalsOf(env), [6, 3]);

  show(env, 's14', 20, 10); // 刚好 +3 不算跳读：s13 一屏对应 +3
  assert.deepEqual(totalsOf(env), [7, 6]);
});

test('回看的屏不计入屏数', () => {
  const env = setup();
  show(env, 'r1', 10, 10);
  show(env, 'r2', 11, 20); // 起点
  show(env, 'r3', 11, 30);
  show(env, 'r2', 11, 40); // 回看
  show(env, 'r3', 11, 50); // 回看
  show(env, 'r4', 12, 0); // r2、r3 两个新屏对应 +1，回看的两屏不算
  assert.deepEqual(samplesOf(env), [10, 20, 30]);
  assert.deepEqual(totalsOf(env), [2, 1]);
});

test('在读过的内容里往前翻、百分比涨了：这一段没有新屏，不计入', () => {
  const env = setup();
  show(env, 't1', 10, 10);
  show(env, 't2', 11, 10);
  show(env, 't3', 11, 10);
  show(env, 't4', 12, 10);
  assert.deepEqual(totalsOf(env), [2, 1]);
  show(env, 't1', 10, 10); // 往回翻，百分比变小，起点作废
  show(env, 't2', 11, 10); // 重新定起点
  show(env, 't3', 11, 10);
  show(env, 't4', 12, 10); // +1，但这一段全是读过的屏
  show(env, 't5', 12, 0);
  assert.deepEqual(totalsOf(env), [2, 1]);
});

test('读不到百分比（null）时不改变百分比状态', () => {
  const env = setup();
  show(env, 's1', 10, 10);
  show(env, 's2', null, 10); // 读不到：不当作跳读，上一次的 10 保留
  show(env, 's3', 11, 10); // 相对 10 的 +1：定起点
  show(env, 's4', 11, 10);
  show(env, 's5', 12, 10); // s3、s4 两屏对应 +1
  assert.deepEqual(totalsOf(env), [2, 1]);
  // 一直读不到时，不产生任何屏数统计，但速度样本照常
  const blind = setup();
  feed(blind, [30, 30, 30], null);
  assert.deepEqual(totalsOf(blind), [0, 0]);
  assert.equal(blind.tracker.summary(null).minPerScreen, 0.5);
  assert.equal(blind.tracker.summary(null).remainingHours, null);
});

test('同一集合重复上报：不拆屏，但百分比照常处理', () => {
  const env = setup();
  show(env, 'a', 10, 10);
  show(env, 'a', 10, 10); // 重复，不是翻页
  show(env, 'b', 11, 10); // 起点
  assert.deepEqual(samplesOf(env), [20]);
  show(env, 'b', 11, 10); // 重复
  show(env, 'c', 12, 0);
  assert.deepEqual(samplesOf(env), [20, 20]);
  assert.deepEqual(totalsOf(env), [1, 1]); // 只有 b 一屏，没有被重复上报算成两屏
});

// ---------- 剩余时间 ----------

test('剩余时间的计算：来自存储的累计数据', () => {
  const env = setup({ samples: [120, 120, 120], screens: 30, pct: 10 });
  const s = env.tracker.summary(40);
  assert.equal(s.minPerScreen, 2);
  near(s.remainingHours, (60 * 3 * 2) / 60); // 6 小时
});

test('剩余时间为 null 的情况：读不到百分比、增量不够、屏数为 0、没有速度', () => {
  const ok = { samples: [60, 60, 60], screens: 5, pct: 2 };
  near(setup(ok).tracker.summary(50).remainingHours, (50 * 2.5 * 1) / 60);
  assert.equal(setup(ok).tracker.summary(null).remainingHours, null);
  assert.equal(setup(ok).tracker.summary(undefined).remainingHours, null);
  assert.equal(setup({ ...ok, pct: 1 }).tracker.summary(50).remainingHours, null);
  assert.equal(setup({ ...ok, screens: 0 }).tracker.summary(50).remainingHours, null);
  const noSpeed = setup({ samples: [60, 60], screens: 5, pct: 2 }).tracker.summary(50);
  assert.equal(noSpeed.minPerScreen, null);
  assert.equal(noSpeed.remainingHours, null);
});

test('百分比大于等于 100 时剩余时间是 0，不会出现负数', () => {
  const env = setup({ samples: [60, 60, 60], screens: 5, pct: 2 });
  assert.equal(env.tracker.summary(100).remainingHours, 0);
  assert.equal(env.tracker.summary(120).remainingHours, 0);
});

// ---------- 持久化 ----------

test('saved() 与 createPaceTracker({ saved }) 往返一致，速度和剩余时间也一致', () => {
  const a = setup();
  readThreePerPct(a);
  const saved1 = plain(a.tracker.saved());
  assert.deepEqual(saved1, { samples: [60, 60, 60, 60, 60, 60], screens: 6, pct: 2 });

  const b = setup(saved1);
  assert.deepEqual(plain(b.tracker.saved()), saved1);
  assert.equal(b.tracker.summary(13).minPerScreen, a.tracker.summary(13).minPerScreen);
  assert.equal(b.tracker.summary(13).remainingHours, a.tracker.summary(13).remainingHours);
});

test('读入存储数据后继续累计，不改动传入的对象；saved() 返回副本', () => {
  const stored = { samples: [60, 60, 60], screens: 6, pct: 2 };
  const env = setup(stored);
  feed(env, [30, 30]);
  assert.deepEqual(stored, { samples: [60, 60, 60], screens: 6, pct: 2 });
  assert.deepEqual(samplesOf(env), [60, 60, 60, 30, 30]);

  const out = env.tracker.saved();
  out.samples.push(999);
  out.screens = 999;
  out.pct = 999;
  assert.deepEqual(plain(env.tracker.saved()), { samples: [60, 60, 60, 30, 30], screens: 6, pct: 2 });
});

test('读入的存储数据：样本超过上限时保留最近的，格式不对的字段按空处理', () => {
  const many = Array.from({ length: 40 }, (_, i) => 10 + i);
  assert.deepEqual(samplesOf(setup({ samples: many, screens: 1, pct: 1 })), many.slice(-30));

  const empty = { samples: [], screens: 0, pct: 0 };
  for (const bad of [undefined, null, 5, 'x', [], {}, { samples: 'a', screens: 'b', pct: NaN }]) {
    assert.deepEqual(plain(setup(bad).tracker.saved()), empty, String(JSON.stringify(bad)));
  }
  const mixed = { samples: [0, -1, NaN, '3', null, 70, Infinity], screens: -5, pct: Infinity };
  assert.deepEqual(plain(setup(mixed).tracker.saved()), { samples: [70], screens: 0, pct: 0 });
});

test('不传参数也能创建，默认用 Date.now', () => {
  const tracker = createPaceTracker();
  tracker.view(['a'], 10);
  tracker.view(['b'], 10);
  assert.equal(tracker.summary(10).minPerScreen, null);
  assert.equal(plain(tracker.saved()).samples.length, 0); // 两次 view 间隔几乎为 0，不到 3 秒，不计入
});

// ---------- 显示文字 ----------

test('formatPace：速度和剩余时间都有（小时，1 位小数，整数不显示 ".0"）', () => {
  assert.equal(
    formatPace({ minPerScreen: 1.8, remainingHours: 6.5 }, 37),
    '，目前阅读速度为 1.8 分钟/页，预计还需要 6.5 小时可以阅读完本书。',
  );
  // 四舍五入到 1 位小数
  assert.equal(
    formatPace({ minPerScreen: 1.84, remainingHours: 6.56 }, 37),
    '，目前阅读速度为 1.8 分钟/页，预计还需要 6.6 小时可以阅读完本书。',
  );
  assert.equal(
    formatPace({ minPerScreen: 1.86, remainingHours: 12 }, 10),
    '，目前阅读速度为 1.9 分钟/页，预计还需要 12 小时可以阅读完本书。',
  );
});

test('formatPace：速度是整数时不显示小数点，只有非整数才显示 1 位小数', () => {
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: null }, 37), '，目前阅读速度为 2 分钟/页，剩余时间还在统计。');
  // 1.96 四舍五入到 1 位是 2.0，同样不显示小数点
  assert.equal(formatPace({ minPerScreen: 1.96, remainingHours: null }, 37), '，目前阅读速度为 2 分钟/页，剩余时间还在统计。');
  assert.equal(formatPace({ minPerScreen: 1.84, remainingHours: null }, 37), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
  // 只有速度那半句时同样适用
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: 0 }, 100), '，目前阅读速度为 2 分钟/页。');
  // 剩余小时数 1.96 四舍五入到 2.0，显示 2 小时
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: 1.96 }, 37), '，目前阅读速度为 2 分钟/页，预计还需要 2 小时可以阅读完本书。');
});

test('formatPace：剩余不足 1 小时按分钟显示，分钟取整', () => {
  assert.equal(
    formatPace({ minPerScreen: 1.8, remainingHours: 40 / 60 }, 95),
    '，目前阅读速度为 1.8 分钟/页，预计还需要 40 分钟可以阅读完本书。',
  );
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.508 }, 95), '，目前阅读速度为 1.8 分钟/页，预计还需要 30 分钟可以阅读完本书。');
  // 刚好 1 小时按小时显示
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 1 }, 95), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 小时可以阅读完本书。');
  // 四舍五入到 60 分钟时改按小时显示，不出现"60 分钟"
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.995 }, 95), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 小时可以阅读完本书。');
  // 不足半分钟也不显示"0 分钟"
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.001 }, 99), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 分钟可以阅读完本书。');
});

test('formatPace：只有速度时，剩余时间还在统计', () => {
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: null }, 37), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
  // 读不到百分比时同样如此
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: null }, null), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
});

test('formatPace：速度和剩余时间都没有，只说阅读速度还在统计', () => {
  assert.equal(formatPace({ minPerScreen: null, remainingHours: null }, 37), '，阅读速度还在统计。');
  assert.equal(formatPace(null, 37), '，阅读速度还在统计。');
  assert.equal(formatPace(undefined, null), '，阅读速度还在统计。');
});

test('formatPace：百分比大于等于 100 时只显示速度那半句', () => {
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0 }, 100), '，目前阅读速度为 1.8 分钟/页。');
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 3 }, 100.5), '，目前阅读速度为 1.8 分钟/页。');
  // 99.9 还没读完
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.01 }, 99.9), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 分钟可以阅读完本书。');
  // 读完了但没有速度
  assert.equal(formatPace({ minPerScreen: null, remainingHours: null }, 100), '，阅读速度还在统计。');
});

test('formatPace：所有文字都以"，"开头，直接接在"当前阅读至37%"后面', () => {
  const cases = [
    [{ minPerScreen: 1.8, remainingHours: 6.5 }, 37],
    [{ minPerScreen: 1.8, remainingHours: 0.2 }, 37],
    [{ minPerScreen: 1.8, remainingHours: null }, 37],
    [{ minPerScreen: null, remainingHours: null }, 37],
    [{ minPerScreen: 1.8, remainingHours: 0 }, 100],
    [null, null],
  ];
  for (const [summary, pct] of cases) assert.ok(formatPace(summary, pct).startsWith('，'));
});

// ---------- pace.js：计时条件（页面可见、窗口焦点、锁屏、休眠）----------
// pace.js 是 classic script，依赖 document、window、chrome。这里用一个假环境加载它：
// 假时钟和假定时器（advance 让时间前进并触发到期的定时器，jump 让时钟前进但不触发定时器，模拟电脑休眠），
// 假的 chrome（记录监听、存储写入和发出的消息）。统计结果通过 pagehide 时写进存储的数据来读。

const PACE_JS = readFileSync(new URL('../src/content/pace.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const BOOK = 'book';
const STORE_KEY = `${STORAGE_PREFIX}pace:${BOOK}`;

// visibility：初始的 document.visibilityState。ask：刚加载时发出询问后的处理，返回 Promise，默认报错（后台没有回应）。
function startPage({ visibility = 'visible', ask = () => Promise.reject(new Error('Receiving end does not exist')) } = {}) {
  let clock = 5_000_000;
  let timerSeq = 1;
  const timers = new Map(); // id -> { at, every, fn }
  const logs = [];
  const writes = [];
  const sent = [];
  const doc = { visibilityState: visibility, body: {}, listeners: {} };
  const win = { listeners: {} };
  const messageListeners = [];
  const listenOn = (target) => ({
    addEventListener: (type, fn) => {
      target.listeners[type] = fn;
    },
    removeEventListener: (type, fn) => {
      if (target.listeners[type] === fn) delete target.listeners[type];
    },
  });
  Object.assign(doc, listenOn(doc), { createTreeWalker: () => ({ nextNode: () => null }) });
  Object.assign(win, listenOn(win));

  const chrome = {
    runtime: {
      id: 'ext-id',
      onMessage: {
        addListener: (fn) => messageListeners.push(fn),
        removeListener: (fn) => {
          const i = messageListeners.indexOf(fn);
          if (i >= 0) messageListeners.splice(i, 1);
        },
      },
      sendMessage: (m) => {
        sent.push(m);
        return ask(m);
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async (obj) => {
          writes.push(structuredClone(obj));
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  const sb = {
    console: { info: (m) => logs.push(String(m)), log() {}, warn() {} },
    document: doc,
    window: win,
    chrome,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    Date: { now: () => clock },
    setTimeout: (fn, ms) => {
      const id = timerSeq++;
      timers.set(id, { at: clock + ms, every: 0, fn });
      return id;
    },
    setInterval: (fn, ms) => {
      const id = timerSeq++;
      timers.set(id, { at: clock + ms, every: ms, fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id),
  };
  runInNewContext(source, sb, { filename: 'pace-core.js' });
  runInNewContext(PACE_JS, sb, { filename: 'pace.js' });

  return {
    sb,
    logs,
    sent,
    timers,
    doc,
    win,
    messageListeners,
    chrome,
    // 时间前进 ms 毫秒，途中按顺序触发到期的定时器。
    advance(ms) {
      const target = clock + ms;
      for (;;) {
        let nextId = null;
        for (const [id, t] of timers) if (t.at <= target && (nextId === null || t.at < timers.get(nextId).at)) nextId = id;
        if (nextId === null) break;
        const t = timers.get(nextId);
        clock = Math.max(clock, t.at);
        if (t.every) t.at = clock + t.every;
        else timers.delete(nextId);
        t.fn();
      }
      clock = Math.max(clock, target);
    },
    // 电脑休眠：时钟前进，定时器没有机会触发。
    jump(ms) {
      clock += ms;
    },
    // 后台推来状态，返回监听的返回值。
    push(focused, locked, sender = { id: 'ext-id' }) {
      return messageListeners[0]({ type: 'dra:attention', focused, locked }, sender, () => {
        throw new Error('不应该调用 sendResponse');
      });
    },
    position(ids) {
      sb.DraPaceSink.onPosition(BOOK, ids);
    },
    // 读最近一次写进存储的速度样本：触发 pagehide 把没写的数据写出来。
    samples() {
      if (win.listeners.pagehide) win.listeners.pagehide();
      const last = writes.at(-1);
      return last ? last[STORE_KEY].samples : null;
    },
  };
}

// 打开一本书的第一屏，等存储读完、追踪器建好。
async function openBook(page) {
  page.position(['p0']);
  await flush();
}

const hasHeartbeat = (page) => [...page.timers.values()].some((t) => t.every === 5000);

test('pace.js 基线：一直在计时，翻页时上一屏的时长是一个样本；心跳不改变结果', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(20_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [20]);
  assert.deepEqual(page.logs, []);
});

test('pace.js 窗口失去焦点：暂停，心跳停掉；恢复后继续，恢复后第一次心跳不会被误判成休眠', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  assert.ok(hasHeartbeat(page));
  assert.equal(page.push(false, false), false);
  assert.equal(hasHeartbeat(page), false);
  page.advance(1000_000); // 在别的应用里待了很久
  page.push(true, false);
  assert.ok(hasHeartbeat(page));
  page.advance(5_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [15]);
  assert.deepEqual(page.logs, ['[dra] 计时暂停：窗口失去焦点', '[dra] 计时恢复']);
});

test('pace.js 锁屏：暂停；解锁后恢复', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.push(true, true);
  page.advance(600_000);
  page.push(true, false);
  page.advance(7_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [17]);
  assert.deepEqual(page.logs, ['[dra] 计时暂停：屏幕已锁定', '[dra] 计时恢复']);
});

test('pace.js 页面不可见：暂停；几个原因叠加时，全部消失才恢复，状态没变的事件不打日志', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.doc.visibilityState = 'hidden';
  page.doc.listeners.visibilitychange();
  page.push(false, false); // 又失去了焦点，但已经是暂停状态
  page.advance(60_000);
  page.doc.visibilityState = 'visible';
  page.doc.listeners.visibilitychange(); // 页面可见了，但窗口还没有焦点
  page.advance(60_000);
  page.push(true, false);
  page.advance(5_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [15]);
  assert.deepEqual(page.logs, ['[dra] 计时暂停：页面不可见', '[dra] 计时恢复']);
});

test('pace.js 一开始就不可见：不起心跳，变成可见后才起', async () => {
  const page = startPage({ visibility: 'hidden' });
  assert.equal(page.timers.size, 0);
  await openBook(page);
  page.advance(50_000);
  page.doc.visibilityState = 'visible';
  page.doc.listeners.visibilitychange();
  assert.deepEqual(page.logs, ['[dra] 计时恢复']);
  assert.ok(hasHeartbeat(page));
  page.advance(8_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [8]);
});

test('pace.js 追踪器还没建好时就暂停了：建好后从恢复才开始计', async () => {
  const page = startPage();
  page.position(['p0']); // 存储还没读回来
  page.push(false, false);
  await flush();
  page.advance(100_000);
  page.push(true, false);
  page.advance(8_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [8]);
});

test('pace.js 休眠：心跳隔了很久，这段不计，打日志', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000); // 心跳在 5 秒和 10 秒
  page.jump(3600_000); // 合盖一小时，定时器没有触发
  page.advance(5_000); // 醒来后第一次心跳
  page.position(['p1']);
  assert.deepEqual(page.samples(), [15]); // 休眠前 10 秒，加醒来后的 5 秒
  assert.deepEqual(page.logs, ['[dra] 检测到休眠 3600 秒，这段不计']);
});

test('pace.js 休眠醒来后，先到的是翻页：翻页前先扣掉休眠的那段', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(3600_000);
  page.position(['p1']); // 心跳还没来得及触发
  assert.deepEqual(page.samples(), [10]);
  assert.deepEqual(page.logs, ['[dra] 检测到休眠 3600 秒，这段不计']);
});

test('pace.js 休眠醒来后，先到的是后台的锁屏消息：先扣掉休眠，再按消息暂停', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(3600_000);
  page.push(true, true); // 合盖后的锁屏事件，醒来才处理
  page.advance(100_000);
  page.push(true, false);
  page.advance(5_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [15]);
  assert.deepEqual(page.logs, ['[dra] 检测到休眠 3600 秒，这段不计', '[dra] 计时暂停：屏幕已锁定', '[dra] 计时恢复']);
});

test('pace.js 休眠醒来后，先到的是可见性变化：同样先扣掉休眠', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(3600_000);
  page.doc.visibilityState = 'hidden';
  page.doc.listeners.visibilitychange();
  page.doc.visibilityState = 'visible';
  page.doc.listeners.visibilitychange();
  page.advance(5_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [15]);
  assert.equal(page.logs.filter((l) => l.includes('休眠')).length, 1);
});

test('pace.js 间隔不超过 30 秒不算休眠', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(25_000); // 页面卡了 25 秒
  page.advance(5_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [40]);
  assert.deepEqual(page.logs, []);
});

test('pace.js 不可信的消息一律忽略：来源不对、字段不是布尔值、别的消息类型；不回复、返回 false', async () => {
  const page = startPage();
  await openBook(page);
  const noReply = () => {
    throw new Error('不应该调用 sendResponse');
  };
  const listener = page.messageListeners[0];
  const bad = [
    [{ type: 'dra:attention', focused: false, locked: false }, { id: 'other-ext' }],
    [{ type: 'dra:attention', focused: false, locked: false }, {}],
    [{ type: 'dra:attention', focused: false, locked: false }, undefined],
    [{ type: 'dra:attention', focused: 'no', locked: false }, { id: 'ext-id' }],
    [{ type: 'dra:attention', focused: false }, { id: 'ext-id' }],
    [{ type: 'dra:attention', focused: false, locked: 1 }, { id: 'ext-id' }],
    [{ type: 'dra:attention?' }, { id: 'ext-id' }],
    [{ type: 'dra:snapshot' }, { id: 'ext-id' }],
    [{ focused: false, locked: false }, { id: 'ext-id' }],
    [null, { id: 'ext-id' }],
    ['dra:attention', { id: 'ext-id' }],
  ];
  for (const [msg, sender] of bad) assert.equal(listener(msg, sender, noReply), false);
  page.advance(10_000);
  page.position(['p1']);
  assert.deepEqual(page.samples(), [10]);
  assert.deepEqual(page.logs, []);
});

test('pace.js 刚加载时询问后台：发出 dra:attention?，按回复的状态开始', async () => {
  const page = startPage({ ask: () => Promise.resolve({ type: 'dra:attention', focused: false, locked: false }) });
  assert.deepEqual(plain(page.sent), [{ type: 'dra:attention?' }]);
  await flush();
  assert.deepEqual(page.logs, ['[dra] 计时暂停：窗口失去焦点']);
});

test('pace.js 询问问不到或回复格式不对：保持默认（有焦点、没锁屏），行为和以前一样', async () => {
  const replies = [
    () => Promise.reject(new Error('Receiving end does not exist')),
    () => Promise.resolve(undefined),
    () => Promise.resolve(null),
    () => Promise.resolve({ type: 'dra:attention', focused: 'no', locked: false }),
    () => Promise.resolve({ type: 'dra:attention', focused: false }),
    () => Promise.resolve({ type: 'other', focused: false, locked: true }),
    () => {
      throw new Error('sendMessage 同步抛出');
    },
  ];
  for (const ask of replies) {
    const page = startPage({ ask });
    await flush();
    await openBook(page);
    page.advance(10_000);
    page.position(['p1']);
    assert.deepEqual(page.samples(), [10]);
    assert.deepEqual(page.logs, []);
  }
});

test('pace.js 询问的回复比后台推来的状态晚到：回复是旧的，丢弃', async () => {
  let answer;
  const page = startPage({ ask: () => new Promise((resolve) => (answer = resolve)) });
  page.push(true, true); // 先收到推送：锁屏
  assert.deepEqual(page.logs, ['[dra] 计时暂停：屏幕已锁定']);
  answer({ type: 'dra:attention', focused: true, locked: false }); // 迟到的旧回复
  await flush();
  assert.deepEqual(page.logs, ['[dra] 计时暂停：屏幕已锁定']);
});

test('pace.js stop()：解绑监听、清掉定时器、移除全局的 sink', async () => {
  const page = startPage();
  await openBook(page);
  assert.equal(page.messageListeners.length, 1);
  assert.ok(page.doc.listeners.visibilitychange);
  assert.ok(hasHeartbeat(page));
  page.chrome.runtime.id = undefined; // 扩展被重新加载：旧脚本里的 chrome.runtime.id 取不到了
  page.advance(5_000); // 下一次心跳发现这一点，停掉自己
  assert.equal(page.messageListeners.length, 0);
  assert.equal(page.doc.listeners.visibilitychange, undefined);
  assert.equal(page.win.listeners.pagehide, undefined);
  assert.equal(page.timers.size, 0);
  assert.equal(page.sb.DraPaceSink, undefined);
});

test('pace.js 暂停时 stop()：心跳本来就停着，不会留下定时器', async () => {
  const page = startPage();
  await openBook(page);
  page.push(false, false);
  page.chrome.runtime.id = undefined;
  page.position(['p1']); // alive() 为假，走 stop()
  assert.equal(page.messageListeners.length, 0);
  assert.equal(page.timers.size, 0);
});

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
  return {
    tracker: createPaceTracker({ now: () => t, saved }),
    tick: (sec) => {
      t += sec * 1000;
    },
  };
}

// 看一屏：报告位置 page（总页数 total），之后停留 sec 秒。这一屏要到下一次页码变化时才结算。
function show(env, page, sec = 0, total = 353) {
  env.tracker.view({ page, total });
  env.tick(sec);
}

const samplesOf = (env) => plain(env.tracker.saved().samples);

// 存储里的样本，n 个 [秒数, 页数]
const savedOf = (samples) => ({ v: 2, samples });
const repeat = (n, item) => Array.from({ length: n }, () => [...item]);

// ---------- 常量和加载方式 ----------

test('PACE 的默认阈值，config.js 里的参考副本与它一致', () => {
  assert.deepEqual(plain(PACE), {
    maxSecPerScreen: 600,
    maxAwaySecPerScreen: 300,
    maxPageStep: 10,
    windowPages: 60,
    maxSamples: 300,
    minSamples: 3,
    minPages: 10,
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

// ---------- 样本：前进记一个 [秒数, 页数] ----------

test('前进：结算上一屏，样本是 [停留秒数, 前进的页数]；当前这一屏还没结算', () => {
  const env = setup();
  show(env, 10, 20);
  show(env, 11, 30);
  show(env, 13, 40); // 双栏：前进 2 页
  assert.deepEqual(samplesOf(env), [
    [20, 1],
    [30, 2],
  ]);
});

test('同一页码的重复报告（重新分页、页脚晚到）：不结算、不多算一屏，时长接着累计', () => {
  const env = setup();
  show(env, 10, 10);
  show(env, 10, 10);
  show(env, 10, 10);
  assert.deepEqual(samplesOf(env), []);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[30, 1]]);
});

test('往回翻不记样本，从新位置重新计一屏', () => {
  const env = setup();
  show(env, 10, 5);
  show(env, 8, 5); // 往回翻：10 那屏不记
  show(env, 9, 7); // 8 那屏的 5 秒，前进 1 页
  show(env, 10, 0);
  assert.deepEqual(samplesOf(env), [
    [5, 1],
    [7, 1],
  ]);
});

test('跳读：一次前进超过 10 页不记，刚好 10 页记', () => {
  const env = setup();
  show(env, 10, 5);
  show(env, 20, 5); // 前进 10 页
  show(env, 31, 5); // 前进 11 页：跳读
  show(env, 32, 0);
  assert.deepEqual(samplesOf(env), [
    [5, 10],
    [5, 1],
  ]);
});

test('总页数变了的那一屏不记；页码没变、只有总页数变了也算新的一屏', () => {
  const env = setup();
  show(env, 10, 5, 353);
  show(env, 11, 5, 400); // 总页数变了
  show(env, 12, 0, 400);
  assert.deepEqual(samplesOf(env), [[5, 1]]);

  const same = setup();
  show(same, 10, 5, 353);
  show(same, 10, 5, 400); // 页码没变，总页数变了：不记，新的一屏从这里开始计
  show(same, 11, 0, 400);
  assert.deepEqual(samplesOf(same), [[5, 1]]);
});

test('一屏的时长超过 600 秒视为中途离开，不记；刚好 600 秒记', () => {
  const env = setup();
  show(env, 10, 601);
  show(env, 11, 600);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [[600, 1]]);
});

test('快速翻过也记：不到 1 秒照样是样本；不到 0.05 秒记成 0.1，存储里的样本必须是正数', () => {
  const env = setup();
  show(env, 10, 0.5);
  show(env, 11, 0.04);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [
    [0.5, 1],
    [0.1, 1],
  ]);
  // 存储里读回来不会被当成不合格的样本丢掉
  assert.deepEqual(plain(setup(env.tracker.saved()).tracker.saved()), plain(env.tracker.saved()));
});

test('没有计到时间（0 秒）的屏不记样本', () => {
  const env = setup();
  show(env, 10, 0);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), []);
});

test('样本的秒数保留 1 位小数', () => {
  const env = setup();
  show(env, 10, 12.34);
  show(env, 11, 12.36);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [
    [12.3, 1],
    [12.4, 1],
  ]);
});

test('读不到位置（null）或位置不合格时什么都不做，当前这一屏接着计时', () => {
  const env = setup();
  show(env, 10, 5);
  for (const bad of [null, undefined, {}, 'x', 5, { page: 0, total: 353 }, { page: 1.5, total: 353 }, { page: 354, total: 353 }, { page: '11', total: 353 }, { page: 11, total: 0 }]) {
    env.tracker.view(bad);
    env.tick(1);
  }
  show(env, 11, 0); // 10 那屏一直在计时：5 秒加 10 次各 1 秒
  assert.deepEqual(samplesOf(env), [[15, 1]]);
  // 一开始就读不到：没有当前位置，也没有样本
  const blind = setup();
  blind.tracker.view(null);
  assert.deepEqual(plain(blind.tracker.summary()), {
    minPerScreen: null,
    remainingHours: null,
    done: false,
    secs: 0,
    pages: 0,
    n: 0,
  });
});

test('样本窗口按页数裁剪：去掉最旧的之后页数合计仍然不少于 60 就去掉', () => {
  // 每屏 1 页：窗口里留 60 个
  const one = setup();
  for (let i = 0; i < 70; i++) show(one, 10 + i, 10);
  show(one, 80, 0);
  assert.equal(samplesOf(one).length, 60);
  assert.equal(one.tracker.summary().pages, 60);

  // 每屏 2 页：窗口里留 30 个
  const two = setup();
  for (let i = 0; i < 40; i++) show(two, 10 + 2 * i, 10);
  show(two, 90, 0);
  assert.equal(samplesOf(two).length, 30);
  assert.equal(two.tracker.summary().pages, 60);

  // 每屏 7 页（页数不能整除 60）：去掉最旧的之后不足 60 就不去掉，窗口里是 9 个样本、63 页
  const seven = setup();
  for (let i = 0; i < 15; i++) show(seven, 10 + 7 * i, 10);
  show(seven, 115, 0);
  assert.equal(samplesOf(seven).length, 9);
  assert.equal(seven.tracker.summary().pages, 63);
});

test('样本最多 300 个：超过的从旧的那头去掉；窗口里至少留一个样本', () => {
  const stored = Array.from({ length: 400 }, (_, i) => [i + 1, 0.01]);
  const env = setup(savedOf(stored));
  assert.equal(samplesOf(env).length, 300);
  assert.deepEqual(samplesOf(env)[0], [101, 0.01]);
  show(env, 10, 5);
  show(env, 11, 0);
  const after = samplesOf(env);
  assert.equal(after.length, 300);
  assert.deepEqual(after[0], [102, 0.01]);
  assert.deepEqual(after.at(-1), [5, 1]);

  // 一个样本就超过窗口：留着，不能裁成空
  const big = setup(savedOf([[100, 80]]));
  assert.deepEqual(samplesOf(big), [[100, 80]]);
});

test('读入存储数据时同样按窗口裁剪', () => {
  // 页数合计 75，去掉最旧的 5 页后仍有 70，去掉；再去掉 40 页后只剩 30，不去掉
  const env = setup(
    savedOf([
      [10, 5],
      [10, 40],
      [10, 30],
    ]),
  );
  assert.deepEqual(samplesOf(env), [
    [10, 40],
    [10, 30],
  ]);
});

// ---------- 计时：隐藏、回溯 ----------

test('隐藏期间的时间不计入', () => {
  const env = setup();
  show(env, 10, 10);
  env.tracker.setHidden(true);
  env.tick(500); // 切到别的标签页
  env.tracker.setHidden(false);
  env.tick(20);
  show(env, 11, 15);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [
    [30, 1],
    [15, 1],
  ]);
});

test('重复设置同一个可见性没有效果', () => {
  const env = setup();
  show(env, 10, 10);
  env.tracker.setHidden(true);
  env.tracker.setHidden(true);
  env.tick(100);
  env.tracker.setHidden(false);
  env.tick(5);
  env.tracker.setHidden(false); // 重复的 false 不能把计时起点重置到现在
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[20, 1]]);
});

test('标签页隐藏时翻到的新屏，要等恢复可见后才开始计时', () => {
  const env = setup();
  env.tracker.setHidden(true);
  show(env, 10, 100);
  env.tracker.setHidden(false);
  env.tick(15);
  show(env, 11, 5); // 10 那屏只有恢复可见后的 15 秒
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [
    [15, 1],
    [5, 1],
  ]);
});

test('一直隐藏的屏没有计到时间，不记样本', () => {
  const env = setup();
  env.tracker.setHidden(true);
  show(env, 10, 100);
  show(env, 11, 100);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), []);
});

test('setHidden(true, at)：暂停在过去的时间点，之后那段不计入', () => {
  const env = setup();
  const t0 = 1_000_000;
  show(env, 10, 0);
  env.tick(100); // 心跳停了：电脑休眠，现在才发现
  env.tracker.setHidden(true, t0 + 10_000); // 回溯到最后一次心跳
  env.tracker.setHidden(false); // 从现在恢复
  env.tick(7);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[17, 1]]); // 休眠前 10 秒加恢复后 7 秒
});

test('setHidden(false, at)：从 at 开始计', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tracker.setHidden(true);
  show(env, 10, 50); // 暂停期间翻到新屏，不计时
  env.tracker.setHidden(false, t0 + 30_000); // 恢复发生在过去的 30 秒时（此时时钟已到 50 秒）
  env.tick(5); // 时钟 55 秒
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[25, 1]]); // 从 30 秒算到 55 秒
});

test('at 早于这一屏的开始时间时，加 0，不出现负数', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tick(20);
  show(env, 10, 10); // 这一屏从 t0 + 20 秒开始
  env.tracker.setHidden(true, t0 + 5_000); // 比这一屏的开始还早
  env.tracker.setHidden(false, t0 + 40_000);
  env.tick(4); // 时钟 t0 + 34 秒，比恢复点早，累计按 0 处理
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), []); // 累计 0 秒（不是负数），没有计到时间，不进样本
});

test('at 缺省或不是有限数字时用当前时间', () => {
  const env = setup();
  show(env, 10, 10);
  env.tracker.setHidden(true, undefined);
  env.tick(100);
  env.tracker.setHidden(false, NaN);
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[15, 1]]);
});

test('同一个值重复设置时，带不带 at 都没有效果', () => {
  const env = setup();
  const t0 = 1_000_000;
  show(env, 10, 10);
  env.tracker.setHidden(false, t0 + 8_000); // 已经是计时状态，不能把起点挪到 at
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[15, 1]]);
});

// ---------- 窗口失去焦点（离开）----------

test('setAway：离开的时间单独累计，一屏的有效时长 = 专注时长 + 离开时长', () => {
  const env = setup();
  show(env, 10, 10);
  env.tracker.setAway(true);
  env.tick(100);
  env.tracker.setAway(false);
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[115, 1]]);
});

test('离开时长每屏最多算 300 秒，专注的时间不封顶', () => {
  const env = setup();
  show(env, 10, 10);
  env.tracker.setAway(true);
  env.tick(1000);
  env.tracker.setAway(false);
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[315, 1]]); // 10 + 300 + 5
});

test('超过 600 秒的判断用封顶之后的有效时长', () => {
  const env = setup();
  // 专注 250 + 离开 450（算 300）= 550，没超过 600：记，样本是 550
  show(env, 10, 250);
  env.tracker.setAway(true);
  show(env, 10, 450);
  env.tracker.setAway(false);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[550, 1]]);
  // 专注 301 + 离开（算 300）= 601，超过：不记
  const over = setup();
  show(over, 10, 301);
  over.tracker.setAway(true);
  show(over, 10, 400);
  show(over, 11, 0);
  assert.deepEqual(samplesOf(over), []);
  // 刚好 600 记
  const exact = setup();
  show(exact, 10, 300);
  exact.tracker.setAway(true);
  show(exact, 10, 300);
  show(exact, 11, 0);
  assert.deepEqual(samplesOf(exact), [[600, 1]]);
});

test('away 期间翻页：新的一屏仍是 away，每屏各自封顶', () => {
  const env = setup();
  env.tracker.setAway(true);
  show(env, 10, 400);
  show(env, 11, 400);
  show(env, 12, 0);
  assert.deepEqual(samplesOf(env), [
    [300, 1],
    [300, 1],
  ]);
});

test('hidden 优先于 away：hidden 期间专注和离开都不累计', () => {
  const env = setup();
  show(env, 10, 0);
  env.tracker.setAway(true);
  env.tick(50);
  env.tracker.setHidden(true);
  env.tick(1000); // 页面不可见：不算
  env.tracker.setHidden(false);
  env.tick(20);
  env.tracker.setAway(false);
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[75, 1]]); // 50 + 20 + 5
});

test('hidden 期间改变 away：只改状态，不累计；恢复后按当时的状态记', () => {
  // 离开 400（算 300）之后页面不可见，期间窗口恢复焦点；恢复可见后的 20 秒是专注，不是离开
  const env = setup();
  env.tracker.setAway(true);
  show(env, 10, 400);
  env.tracker.setHidden(true);
  env.tracker.setAway(false);
  env.tick(100);
  env.tracker.setHidden(false);
  env.tick(20);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[320, 1]]);

  // 不可见期间翻到的新屏、同时处于 away：恢复可见后的时间算离开
  const born = setup();
  born.tracker.setHidden(true);
  born.tracker.setAway(true);
  show(born, 10, 100);
  born.tracker.setHidden(false);
  born.tick(400);
  show(born, 11, 0);
  assert.deepEqual(samplesOf(born), [[300, 1]]);
});

test('setAway(true, at)：从过去的时间点起算离开，之前是专注', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tracker.view({ page: 10, total: 353 });
  env.tick(700);
  env.tracker.setAway(true, t0 + 100_000); // 100 秒时失去焦点，现在才知道
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[400, 1]]); // 专注 100，离开 600 算 300（at 被忽略的话是专注 700，超过 600 不记）
});

test('setAway(value, at) 的 at 早于这一屏的开始：按这一屏的开始算，不重复记已经过去的时间', () => {
  const env = setup();
  const t0 = 1_000_000;
  env.tick(20);
  show(env, 10, 5); // 这一屏从 t0 + 20 秒开始，现在 t0 + 25 秒
  env.tracker.setAway(true, t0 + 5_000); // 比这一屏的开始还早
  env.tick(10); // 现在 t0 + 35 秒
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[15, 1]]); // 整屏 15 秒都是离开（起点移到 at 的话会是 30）
});

test('setAway 的 at 缺省或不是有限数字时用当前时间；重复设置同一个值没有效果', () => {
  const env = setup();
  const t0 = 1_000_000;
  show(env, 10, 10);
  env.tracker.setAway(false); // 已经是 false
  env.tracker.setAway(false, t0 + 2_000);
  env.tracker.setAway(true, undefined);
  env.tick(100);
  env.tracker.setAway(true, t0 + 20_000); // 已经是 true，不能把起点挪回去
  env.tracker.setAway(false, NaN);
  env.tick(5);
  show(env, 11, 0);
  assert.deepEqual(samplesOf(env), [[115, 1]]);
});

// ---------- 速度：平均值 ----------

test('少于 3 个样本时速度为 null，满 3 个后是样本秒数的平均值（偶数个也一样）', () => {
  const two = setup();
  show(two, 10, 60);
  show(two, 11, 120);
  show(two, 12, 0);
  assert.equal(two.tracker.summary().minPerScreen, null);

  const three = setup();
  show(three, 10, 60);
  show(three, 11, 120);
  show(three, 12, 90);
  show(three, 13, 0);
  assert.equal(three.tracker.summary().minPerScreen, 90 / 60);

  const four = setup();
  show(four, 10, 60);
  show(four, 11, 120);
  show(four, 12, 90);
  show(four, 13, 30);
  show(four, 14, 0);
  assert.equal(four.tracker.summary().minPerScreen, 75 / 60);
});

test('速度是平均值，不是中位数：一个很长的样本会把它拉高', () => {
  const env = setup(savedOf([[10, 1], [10, 1], [10, 1], [10, 1], [110, 1]]));
  const s = env.tracker.summary();
  near(s.minPerScreen, 30 / 60); // 中位数会是 10 秒，即 1/6 分钟
  assert.equal(s.secs, 150);
  assert.equal(s.pages, 5);
  assert.equal(s.n, 5);
});

test('速度按样本个数平均（一屏），剩余时间按页脚页码平均：双栏每屏前进 2 页时两者相差一倍', () => {
  const env = setup(savedOf([[60, 2], [60, 2], [60, 2], [60, 2], [60, 2]]));
  show(env, 100, 0); // 当前位置 100 / 353
  const s = env.tracker.summary();
  near(s.minPerScreen, 1); // 每屏 60 秒
  near(s.remainingHours, (253 * 30) / 3600); // 每页 30 秒
});

// ---------- 剩余时间 ----------

test('剩余时间 = (总页数 - 当前页码) x (窗口里总秒数 / 总页数) / 3600', () => {
  const env = setup(savedOf(repeat(10, [60, 1])));
  show(env, 100, 0);
  const s = env.tracker.summary();
  assert.equal(s.minPerScreen, 1);
  near(s.remainingHours, (253 * 60) / 3600);
  // 翻页之后用新的位置
  show(env, 101, 0);
  near(env.tracker.summary().remainingHours, (252 * 60) / 3600 / 1);
});

test('窗口里的页数少于 10 时不显示剩余时间，刚好 10 页就显示', () => {
  const nine = setup(savedOf(repeat(9, [60, 1])));
  show(nine, 100, 0);
  assert.equal(nine.tracker.summary().minPerScreen, 1);
  assert.equal(nine.tracker.summary().remainingHours, null);

  const ten = setup(savedOf(repeat(10, [60, 1])));
  show(ten, 100, 0);
  assert.notEqual(ten.tracker.summary().remainingHours, null);
});

test('还没有读到位置时没有剩余时间；读不到页脚之后用最后一次读到的位置', () => {
  const env = setup(savedOf(repeat(10, [60, 1])));
  assert.equal(env.tracker.summary().remainingHours, null);
  show(env, 100, 0);
  env.tracker.view(null);
  near(env.tracker.summary().remainingHours, (253 * 60) / 3600);
});

test('读到最后一页：done 为 true，剩余时间是 0，不会出现负数', () => {
  const env = setup(savedOf(repeat(10, [60, 1])));
  assert.equal(env.tracker.summary().done, false); // 没有位置
  show(env, 352, 0);
  assert.equal(env.tracker.summary().done, false);
  near(env.tracker.summary().remainingHours, 60 / 3600);
  show(env, 353, 0);
  assert.equal(env.tracker.summary().done, true);
  assert.equal(env.tracker.summary().remainingHours, 0);
});

// ---------- 持久化 ----------

test('saved() 与 createPaceTracker({ saved }) 往返一致，速度和剩余时间也一致', () => {
  const a = setup();
  for (let i = 0; i < 12; i++) show(a, 10 + i, 30 + i);
  show(a, 22, 0);
  const saved1 = plain(a.tracker.saved());
  assert.equal(saved1.v, 2);
  assert.equal(saved1.samples.length, 12);

  const b = setup(saved1);
  assert.deepEqual(plain(b.tracker.saved()), saved1);
  show(a, 100, 0);
  show(b, 100, 0);
  assert.equal(b.tracker.summary().minPerScreen, a.tracker.summary().minPerScreen);
  assert.equal(b.tracker.summary().remainingHours, a.tracker.summary().remainingHours);
});

test('读入存储数据后继续累计，不改动传入的对象；saved() 返回副本', () => {
  const stored = savedOf([[60, 1], [60, 1], [60, 1]]);
  const env = setup(stored);
  show(env, 10, 30);
  show(env, 11, 30);
  show(env, 12, 0);
  assert.deepEqual(stored, savedOf([[60, 1], [60, 1], [60, 1]]));
  assert.deepEqual(samplesOf(env), [[60, 1], [60, 1], [60, 1], [30, 1], [30, 1]]);

  const out = env.tracker.saved();
  out.samples.push([999, 9]);
  out.samples[0][0] = 999;
  out.v = 999;
  assert.deepEqual(plain(env.tracker.saved()), savedOf([[60, 1], [60, 1], [60, 1], [30, 1], [30, 1]]));
});

test('旧格式（没有 v、v 不是 2、{ samples, screens, pct }）整个作废，按空处理', () => {
  const empty = savedOf([]);
  const olds = [
    { samples: [60, 60, 60], screens: 6, pct: 2 },
    { samples: [[60, 1], [60, 1], [60, 1]] },
    { v: 1, samples: [[60, 1], [60, 1], [60, 1]] },
    { v: '2', samples: [[60, 1]] },
    { v: 3, samples: [[60, 1]] },
  ];
  for (const old of olds) assert.deepEqual(plain(setup(old).tracker.saved()), empty, JSON.stringify(old));
  for (const bad of [undefined, null, 5, 'x', [], {}, { v: 2 }, { v: 2, samples: 'a' }]) {
    assert.deepEqual(plain(setup(bad).tracker.saved()), empty, String(JSON.stringify(bad)));
  }
});

test('读入的存储数据：不合格的样本丢掉，合格的留下', () => {
  const mixed = savedOf([[0, 1], [1, 0], [-1, 2], [NaN, 1], [1, Infinity], ['3', 1], [1], [1, 2, 3], null, 'ab', {}, [60, 2], [30.5, 1.5]]);
  assert.deepEqual(samplesOf(setup(mixed)), [
    [60, 2],
    [30.5, 1.5],
  ]);
});

test('不传参数也能创建，默认用 Date.now', () => {
  const tracker = createPaceTracker();
  tracker.view({ page: 10, total: 353 });
  tracker.view({ page: 11, total: 353 });
  assert.equal(tracker.summary().minPerScreen, null);
  assert.ok(plain(tracker.saved()).samples.length <= 1); // 两次 view 间隔几乎为 0
});

// ---------- 显示文字 ----------

test('formatPace：速度和剩余时间都有（小时，1 位小数，整数不显示 ".0"）', () => {
  assert.equal(
    formatPace({ minPerScreen: 1.8, remainingHours: 6.5 }),
    '，目前阅读速度为 1.8 分钟/页，预计还需要 6.5 小时可以阅读完本书。',
  );
  // 四舍五入到 1 位小数
  assert.equal(
    formatPace({ minPerScreen: 1.84, remainingHours: 6.56 }),
    '，目前阅读速度为 1.8 分钟/页，预计还需要 6.6 小时可以阅读完本书。',
  );
  assert.equal(
    formatPace({ minPerScreen: 1.86, remainingHours: 12 }),
    '，目前阅读速度为 1.9 分钟/页，预计还需要 12 小时可以阅读完本书。',
  );
});

test('formatPace：速度是整数时不显示小数点，只有非整数才显示 1 位小数', () => {
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: null }), '，目前阅读速度为 2 分钟/页，剩余时间还在统计。');
  // 1.96 四舍五入到 1 位是 2.0，同样不显示小数点
  assert.equal(formatPace({ minPerScreen: 1.96, remainingHours: null }), '，目前阅读速度为 2 分钟/页，剩余时间还在统计。');
  assert.equal(formatPace({ minPerScreen: 1.84, remainingHours: null }), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
  // 只有速度那半句时同样适用
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: 0, done: true }), '，目前阅读速度为 2 分钟/页。');
  // 剩余小时数 1.96 四舍五入到 2.0，显示 2 小时
  assert.equal(formatPace({ minPerScreen: 2, remainingHours: 1.96 }), '，目前阅读速度为 2 分钟/页，预计还需要 2 小时可以阅读完本书。');
});

test('formatPace：剩余不足 1 小时按分钟显示，分钟取整', () => {
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 40 / 60 }), '，目前阅读速度为 1.8 分钟/页，预计还需要 40 分钟可以阅读完本书。');
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.508 }), '，目前阅读速度为 1.8 分钟/页，预计还需要 30 分钟可以阅读完本书。');
  // 刚好 1 小时按小时显示
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 1 }), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 小时可以阅读完本书。');
  // 四舍五入到 60 分钟时改按小时显示，不出现"60 分钟"
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.995 }), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 小时可以阅读完本书。');
  // 不足半分钟也不显示"0 分钟"
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0.001 }), '，目前阅读速度为 1.8 分钟/页，预计还需要 1 分钟可以阅读完本书。');
});

test('formatPace：只有速度时，剩余时间还在统计', () => {
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: null }), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: null, done: false }), '，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。');
});

test('formatPace：速度和剩余时间都没有，只说阅读速度还在统计', () => {
  assert.equal(formatPace({ minPerScreen: null, remainingHours: null }), '，阅读速度还在统计。');
  assert.equal(formatPace(null), '，阅读速度还在统计。');
  assert.equal(formatPace(undefined), '，阅读速度还在统计。');
  assert.equal(formatPace({}), '，阅读速度还在统计。');
});

test('formatPace：读到最后一页（done）时只显示速度那半句，剩余时间有没有都一样', () => {
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 0, done: true }), '，目前阅读速度为 1.8 分钟/页。');
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: 3, done: true }), '，目前阅读速度为 1.8 分钟/页。');
  assert.equal(formatPace({ minPerScreen: 1.8, remainingHours: null, done: true }), '，目前阅读速度为 1.8 分钟/页。');
  // 读完了但没有速度
  assert.equal(formatPace({ minPerScreen: null, remainingHours: null, done: true }), '，阅读速度还在统计。');
});

test('formatPace：所有文字都以"，"开头，直接接在"当前阅读至37%"后面', () => {
  const cases = [
    { minPerScreen: 1.8, remainingHours: 6.5 },
    { minPerScreen: 1.8, remainingHours: 0.2 },
    { minPerScreen: 1.8, remainingHours: null },
    { minPerScreen: null, remainingHours: null },
    { minPerScreen: 1.8, remainingHours: 0, done: true },
    null,
  ];
  for (const summary of cases) assert.ok(formatPace(summary).startsWith('，'));
});

test('追踪器的 summary 直接交给 formatPace：读完前后的文字', () => {
  const env = setup(savedOf(repeat(10, [60, 1])));
  show(env, 100, 0);
  assert.equal(formatPace(env.tracker.summary()), '，目前阅读速度为 1 分钟/页，预计还需要 4.2 小时可以阅读完本书。');
  show(env, 353, 0);
  assert.equal(formatPace(env.tracker.summary()), '，目前阅读速度为 1 分钟/页。');
});

// ---------- pace.js：位置、计时条件（页面可见、窗口焦点、锁屏、休眠）----------
// pace.js 是 classic script，依赖 document、window、chrome。这里用一个假环境加载它：
// 假时钟和假定时器（advance 让时间前进并触发到期的定时器，jump 让时钟前进但不触发定时器，模拟电脑休眠），
// 假的 chrome（记录监听、存储写入和发出的消息），假的页脚元素（页码从页脚读，setFooter 改它），
// 假的 MutationObserver（mutate 触发它的回调，模拟页脚晚于翻页通知才更新）。
// 统计结果通过 pagehide 时写进存储的数据来读。

const PACE_JS = readFileSync(new URL('../src/content/pace.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const BOOK = 'book';
const STORE_KEY = `${STORAGE_PREFIX}pace:${BOOK}`;
const FOOTER = '.iget-reader-footer-pages';
const TOOLBAR = '.book-pages .page';

// 页脚元素。texts 是数组时每个字符串是一个子元素（textContent 拼起来不带分隔，和真实页面一样），是字符串时没有子元素。
function footerEl(texts) {
  if (Array.isArray(texts)) return { textContent: texts.join(''), children: texts.map((t) => ({ textContent: t, children: [] })) };
  return { textContent: texts, children: [] };
}

// visibility：初始的 document.visibilityState。ask：刚加载时发出询问后的处理，返回 Promise，默认报错（后台没有回应）。
function startPage({ visibility = 'visible', ask = () => Promise.reject(new Error('Receiving end does not exist')) } = {}) {
  let clock = 5_000_000;
  let timerSeq = 1;
  const timers = new Map(); // id -> { at, every, fn }
  const logs = [];
  const writes = [];
  const sent = [];
  const elements = new Map(); // 选择器 -> 页脚元素
  const observers = [];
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
  Object.assign(doc, listenOn(doc), {
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelector: (selector) => elements.get(selector) || null,
  });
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
      constructor(callback) {
        observers.push(callback);
      }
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

  const setElement = (selector, texts) => {
    if (texts === null) elements.delete(selector);
    else elements.set(selector, footerEl(texts));
  };

  const page = {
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
    // 页脚和工具栏的页码。texts 为 null 时元素不存在。
    setFooter: (texts) => setElement(FOOTER, texts),
    setToolbar: (texts) => setElement(TOOLBAR, texts),
    // content.js 通知翻页了（页块 id 不重要，页码从页脚读）。
    position(ids = ['p']) {
      sb.DraPaceSink.onPosition(BOOK, ids);
    },
    // 翻到第 n 页：页脚先更新，再通知。
    turn(n, total = 353) {
      page.setFooter([`${n} / ${total}`]);
      page.position([`p${n}`]);
    },
    // DOM 发生变动（观察器的回调），之后 200 毫秒去抖到点才重新读页脚。
    mutate() {
      for (const cb of observers) cb([{ target: { nodeType: 1, closest: () => null }, type: 'characterData', removedNodes: [], addedNodes: [] }]);
    },
    // 读最近一次写进存储的数据：触发 pagehide 把没写的数据写出来。
    saved() {
      if (win.listeners.pagehide) win.listeners.pagehide();
      const last = writes.at(-1);
      return last ? last[STORE_KEY] : null;
    },
    samples() {
      const saved = page.saved();
      return saved ? saved.samples : null;
    },
  };
  return page;
}

// 打开一本书，停在第 n 页，等存储读完、追踪器建好。
async function openBook(page, n = 10) {
  page.turn(n);
  await flush();
}

const hasHeartbeat = (page) => [...page.timers.values()].some((t) => t.every === 5000);

test('pace.js 基线：一直在计时，翻页时上一屏的时长和前进的页数是一个样本；心跳不改变结果', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(20_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[20, 1]]);
  assert.equal(page.saved().v, 2);
  assert.deepEqual(page.logs, []);
});

test('pace.js 同一页码的位置通知（重新分页）：不结算、不多算一屏，时长接着累计', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.position(['q1']); // 开关侧边栏后页块 id 全换了，页脚的页码没变
  page.advance(10_000);
  page.position(['q2', 'q3']);
  page.advance(5_000);
  assert.deepEqual(page.samples(), []); // 一屏都没有结算过
  page.turn(11);
  assert.deepEqual(page.samples(), [[25, 1]]);
});

test('pace.js 页脚晚于位置通知才更新：DOM 变动后补报，不用等下一次通知，也不需要找到"当前阅读至"', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(20_000);
  page.position(['p1']); // 页脚还是 10
  page.advance(5_000);
  page.setFooter(['11 / 353']);
  page.mutate();
  page.advance(200); // 去抖到点，重新读页脚
  assert.deepEqual(page.samples(), [[25.2, 1]]);
});

test('pace.js 页脚读不到时不记，当前这一屏接着计时；读得到之后再结算', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.setFooter(null);
  page.position(['p1']);
  page.advance(10_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[20, 1]]);
});

// 打开书时页脚是 before，10 秒后变成 after，返回这时存储里的样本。
// 双方都是 { footer, toolbar }，footer 和 toolbar 是 setFooter、setToolbar 的参数（null 表示没有这个元素）。
async function flipSamples(before, after) {
  const page = startPage();
  page.setFooter(before.footer ?? null);
  page.setToolbar(before.toolbar ?? null);
  page.position(['p0']);
  await flush();
  page.advance(10_000);
  page.setFooter(after.footer ?? null);
  page.setToolbar(after.toolbar ?? null);
  page.position(['p1']);
  return page.samples();
}

test('readPos：单个页码', async () => {
  assert.deepEqual(await flipSamples({ footer: ['10 / 353'] }, { footer: ['13 / 353'] }), [[10, 3]]);
});

test('readPos：双栏有两个页码，取较大的那个（只有右栏的页码变了也算前进）', async () => {
  assert.deepEqual(await flipSamples({ footer: ['209 / 353', '211 / 353'] }, { footer: ['209 / 353', '212 / 353'] }), [[10, 1]]);
  assert.deepEqual(await flipSamples({ footer: ['209 / 353', '211 / 353'] }, { footer: ['213 / 353', '215 / 353'] }), [[10, 4]]);
});

test('readPos：两个页码的 textContent 拼在一起没有分隔时，每个子元素单独读，总页数不会粘成 353211', async () => {
  const before = { footer: ['209 / 353', '211 / 353'] };
  assert.equal(footerEl(before.footer).textContent, '209 / 353211 / 353');
  assert.deepEqual(await flipSamples(before, { footer: ['211 / 353', '213 / 353'] }), [[10, 2]]);
});

test('readPos：页脚元素没有子元素时，在它自己的文字里找所有页码', async () => {
  assert.deepEqual(await flipSamples({ footer: '209 / 353 211 / 353' }, { footer: '209 / 353 212 / 353' }), [[10, 1]]);
  assert.deepEqual(await flipSamples({ footer: '209/353' }, { footer: '  210  /  353  ' }), [[10, 1]]);
});

test('readPos：读不到页脚时用工具栏里的页码；两处都有时只看页脚', async () => {
  assert.deepEqual(await flipSamples({ toolbar: '209 / 353' }, { toolbar: '210 / 353' }), [[10, 1]]);
  // 页脚存在时工具栏的变化不算：页脚前进 3 页，工具栏没动
  assert.deepEqual(await flipSamples({ footer: ['100 / 353'], toolbar: '5 / 353' }, { footer: ['103 / 353'], toolbar: '5 / 353' }), [[10, 3]]);
  // 只有工具栏在变、页脚没变：不算前进
  assert.deepEqual(await flipSamples({ footer: ['100 / 353'], toolbar: '5 / 353' }, { footer: ['100 / 353'], toolbar: '9 / 353' }), []);
});

test('readPos：见过页脚之后页脚暂时不见了，不改用工具栏（左栏的页码），这一屏接着计时', async () => {
  const page = startPage();
  page.setFooter(['209 / 353', '211 / 353']);
  page.setToolbar('209 / 353');
  page.position(['p0']);
  await flush();
  page.advance(10_000);
  page.setFooter(null); // 页脚短暂不见了，工具栏还是左栏的 209
  page.position(['p0b']);
  page.advance(10_000);
  page.setFooter(['213 / 353', '215 / 353']);
  page.setToolbar('213 / 353');
  page.position(['p1']);
  // 混用的话：211 到 209 算往回翻，209 到 215 记成 10 秒 6 页
  assert.deepEqual(page.samples(), [[20, 4]]);
});

test('readPos：读不到的各种情况（总页数不一致、页码大于总页数、不是正整数、没有数字、没有元素）都当作没有位置', async () => {
  const unreadable = [
    { footer: ['209 / 353', '211 / 400'] },
    { footer: ['354 / 353'] },
    { footer: ['0 / 353'] },
    { footer: ['5 / 0'] },
    { footer: ['99999999999999999999 / 353'] },
    { footer: ['第 5 页'] },
    { footer: '' },
    { footer: null },
    { footer: null, toolbar: '没有页码' },
  ];
  for (const x of unreadable) {
    const page = startPage();
    page.setFooter(x.footer ?? null);
    page.setToolbar(x.toolbar ?? null);
    page.position(['p0']);
    await flush();
    page.advance(10_000); // 读不到的这 10 秒不属于任何一屏
    page.turn(211);
    page.advance(5_000);
    page.turn(212);
    assert.deepEqual(page.samples(), [[5, 1]], JSON.stringify(x));
  }
});

test('pace.js 窗口失去焦点：不暂停，心跳照常；这段时间单独累计，恢复焦点后继续', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  assert.ok(hasHeartbeat(page));
  assert.equal(page.push(false, false), false);
  assert.ok(hasHeartbeat(page)); // 心跳还在跑
  page.advance(100_000); // 在别的程序里待了 100 秒，页面仍在屏幕上
  page.push(true, false);
  assert.ok(hasHeartbeat(page));
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[115, 1]]); // 专注 10 + 离开 100 + 专注 5，一直在计时
  assert.deepEqual(page.logs, ['[dra] 窗口失去焦点，每屏最多再计 5 分钟', '[dra] 窗口恢复焦点']); // 没有"计时暂停"
});

test('pace.js 窗口失去焦点很久：离开的时间每屏最多算 5 分钟；翻页后新的一屏重新封顶', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.push(false, false);
  page.advance(1000_000);
  page.push(true, false);
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[315, 1]]); // 10 + 300 + 5
  page.push(false, false);
  page.advance(1000_000);
  page.turn(12);
  assert.deepEqual(page.samples(), [[315, 1], [300, 1]]);
  // 失去焦点期间的心跳没有被误判成休眠
  assert.equal(page.logs.filter((l) => l.includes('休眠')).length, 0);
});

test('pace.js 失去焦点期间翻页：新的一屏仍然是离开状态', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.push(false, false);
  page.advance(100_000);
  page.turn(11); // 10 + 100
  page.advance(400_000);
  page.turn(12); // 离开 400，算 300
  assert.deepEqual(page.samples(), [[110, 1], [300, 1]]);
});

test('pace.js 锁屏和失去焦点同时发生：先打暂停的日志，再打焦点的日志；恢复时同样的顺序', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.push(false, true);
  assert.equal(hasHeartbeat(page), false); // 锁屏：暂停，心跳停
  page.advance(600_000);
  page.push(true, false);
  assert.ok(hasHeartbeat(page));
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[15, 1]]);
  assert.deepEqual(page.logs, ['[dra] 计时暂停：屏幕已锁定', '[dra] 窗口失去焦点，每屏最多再计 5 分钟', '[dra] 计时恢复', '[dra] 窗口恢复焦点']);
});

test('pace.js 窗口焦点状态没变的消息不重复打日志', async () => {
  const page = startPage();
  await openBook(page);
  page.push(true, false);
  page.push(false, false);
  page.push(false, false);
  page.push(false, true);
  assert.deepEqual(page.logs, ['[dra] 窗口失去焦点，每屏最多再计 5 分钟', '[dra] 计时暂停：屏幕已锁定']);
});

test('pace.js 锁屏：暂停；解锁后恢复', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.push(true, true);
  page.advance(600_000);
  page.push(true, false);
  page.advance(7_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[17, 1]]);
  assert.deepEqual(page.logs, ['[dra] 计时暂停：屏幕已锁定', '[dra] 计时恢复']);
});

test('pace.js 页面不可见：暂停，优先于失去焦点；页面恢复可见后，窗口仍没有焦点的话照样计时（算离开）', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.doc.visibilityState = 'hidden';
  page.doc.listeners.visibilitychange();
  page.push(false, false); // 又失去了焦点，但页面不可见，已经是暂停状态
  page.advance(60_000);
  page.doc.visibilityState = 'visible';
  page.doc.listeners.visibilitychange(); // 页面可见了，窗口还没有焦点：恢复计时，算离开
  page.advance(60_000);
  page.push(true, false);
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[75, 1]]); // 专注 10 + 离开 60 + 专注 5，不可见的 60 秒不计
  assert.deepEqual(page.logs, ['[dra] 计时暂停：页面不可见', '[dra] 窗口失去焦点，每屏最多再计 5 分钟', '[dra] 计时恢复', '[dra] 窗口恢复焦点']);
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
  page.turn(11);
  assert.deepEqual(page.samples(), [[8, 1]]);
});

test('pace.js 追踪器还没建好时就锁屏了：建好后从解锁才开始计', async () => {
  const page = startPage();
  page.turn(10); // 存储还没读回来
  page.push(true, true);
  await flush();
  page.advance(100_000);
  page.push(true, false);
  page.advance(8_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[8, 1]]);
});

test('pace.js 追踪器还没建好时窗口就失去了焦点：建好后按离开计', async () => {
  const page = startPage();
  page.turn(10);
  page.push(false, false);
  await flush();
  page.advance(400_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[300, 1]]); // 离开 400 秒，算 300
});

test('pace.js 休眠：心跳隔了很久，这段不计，打日志', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000); // 心跳在 5 秒和 10 秒
  page.jump(3600_000); // 合盖一小时，定时器没有触发
  page.advance(5_000); // 醒来后第一次心跳
  page.turn(11);
  assert.deepEqual(page.samples(), [[15, 1]]); // 休眠前 10 秒，加醒来后的 5 秒
  assert.deepEqual(page.logs, ['[dra] 检测到休眠 3600 秒，这段不计']);
});

test('pace.js 失去焦点期间休眠：心跳照常工作，这段不计', async () => {
  const page = startPage();
  await openBook(page);
  page.push(false, false);
  page.advance(10_000);
  page.jump(3600_000);
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[15, 1]]); // 休眠前离开 10 秒，加醒来后的 5 秒
  assert.deepEqual(page.logs, ['[dra] 窗口失去焦点，每屏最多再计 5 分钟', '[dra] 检测到休眠 3600 秒，这段不计']);
});

test('pace.js 休眠醒来后，先到的是翻页：翻页前先扣掉休眠的那段', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(3600_000);
  page.turn(11); // 心跳还没来得及触发
  assert.deepEqual(page.samples(), [[10, 1]]);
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
  page.turn(11);
  assert.deepEqual(page.samples(), [[15, 1]]);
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
  page.turn(11);
  assert.deepEqual(page.samples(), [[15, 1]]);
  assert.equal(page.logs.filter((l) => l.includes('休眠')).length, 1);
});

test('pace.js 间隔不超过 30 秒不算休眠', async () => {
  const page = startPage();
  await openBook(page);
  page.advance(10_000);
  page.jump(25_000); // 页面卡了 25 秒
  page.advance(5_000);
  page.turn(11);
  assert.deepEqual(page.samples(), [[40, 1]]);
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
  page.turn(11);
  assert.deepEqual(page.samples(), [[10, 1]]);
  assert.deepEqual(page.logs, []);
});

test('pace.js 刚加载时询问后台：发出 dra:attention?，按回复的状态开始', async () => {
  const page = startPage({ ask: () => Promise.resolve({ type: 'dra:attention', focused: false, locked: false }) });
  assert.deepEqual(plain(page.sent), [{ type: 'dra:attention?' }]);
  await flush();
  assert.deepEqual(page.logs, ['[dra] 窗口失去焦点，每屏最多再计 5 分钟']);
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
    page.turn(11);
    assert.deepEqual(page.samples(), [[10, 1]]);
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
  page.push(true, true); // 锁屏：暂停，心跳停掉
  page.chrome.runtime.id = undefined;
  page.turn(11); // alive() 为假，走 stop()
  assert.equal(page.messageListeners.length, 0);
  assert.equal(page.timers.size, 0);
});

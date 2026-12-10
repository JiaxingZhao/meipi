// 阅读速度和剩余时间的纯计算逻辑（classic script，不是 module，所以整个文件包在 IIFE 里）。
// 不碰 DOM 和 chrome。pace.js 负责把它接到页面上；测试用 node:vm 读入本文件后取 globalThis.DraPace。
//
// 口径：页 = 一屏，也就是翻一次页看到的内容；双页并排时两个页块合起来算 1 页。
// 代码里叫 screen，显示给用户时叫"页"。
//
// 本文件里的 PACE 是权威定义，src/lib/config.js 里有一份参考副本。改动这里的值时，必须同步修改那份。
(function () {
  'use strict';

  const PACE = {
    minSecPerScreen: 3, // 每屏秒数小于它，视为快速翻过，不计入速度样本
    maxSecPerScreen: 600, // 每屏秒数大于它，视为中途离开，不计入速度样本
    maxSamples: 30, // 速度样本只保留最近这么多个
    minSamples: 3, // 样本少于它时不显示速度
    maxPctStep: 3, // 百分比一次增加超过它，或者变小，算跳读
    minPct: 2, // 累计的百分比增量少于它时不显示剩余时间
  };

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // 从存储里读出来的数据不可信：字段缺失、类型不对、样本过多时都按空处理或截断。
  function cleanSaved(saved) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const samples = Array.isArray(s.samples) ? s.samples.filter((v) => isNum(v) && v > 0) : [];
    return {
      samples: samples.slice(-PACE.maxSamples),
      screens: isNum(s.screens) && s.screens > 0 ? s.screens : 0,
      pct: isNum(s.pct) && s.pct > 0 ? s.pct : 0,
    };
  }

  // now：返回毫秒数的函数，测试里注入假时钟。saved：存储里读出的 { samples, screens, pct }，可以为空。
  // 存储字段 pct 是累计的百分比增量，不是当前进度，下面的变量叫 pctSum，避免和参数 pct 混淆。
  function createPaceTracker({ now = Date.now, saved } = {}) {
    const init = cleanSaved(saved);
    const samples = init.samples; // 每屏秒数
    let screenSum = init.screens; // 累计屏数
    let pctSum = init.pct; // 累计百分比增量

    // 下面这些只在本次页面加载内有效，不持久化。
    const seen = new Set(); // 本次加载以来出现过的页块 id
    let hidden = false;
    // 当前这一屏：{ key, isNew, accMs, startedAt }。startedAt 为 null 表示计时暂停（页面不可见、窗口没有焦点等）。
    let cur = null;
    let lastPct = null; // 上一次读到的百分比
    let anchored = false; // 是否已经有计数的起点（起点是某一次 +1 跳变）
    let runScreens = 0; // 从起点开始看过的新屏数

    // 结算当前这一屏。只有新屏才有意义：新屏的有效时长是一个速度样本（范围内才收），
    // 新屏不论时长多少都计入屏数统计。回看的屏什么都不算。
    function settleScreen() {
      if (!cur) return;
      if (cur.startedAt !== null) {
        cur.accMs += Math.max(0, now() - cur.startedAt);
        cur.startedAt = null;
      }
      if (cur.isNew) {
        runScreens += 1;
        const sec = cur.accMs / 1000;
        if (sec >= PACE.minSecPerScreen && sec <= PACE.maxSecPerScreen) {
          samples.push(sec);
          if (samples.length > PACE.maxSamples) samples.splice(0, samples.length - PACE.maxSamples);
        }
      }
      cur = null;
    }

    // 处理新读到的百分比。读不到（null 或不是数字）时什么都不动，上一次的值保留。
    function notePct(pct) {
      if (!isNum(pct)) return;
      if (lastPct === null) {
        // 页面刚加载：只记下当前值，起点还没有。
        lastPct = pct;
        anchored = false;
        runScreens = 0;
        return;
      }
      const delta = pct - lastPct;
      if (delta === 0) return;
      if (delta < 0 || delta > PACE.maxPctStep) {
        // 跳读：起点作废，等下一次跳变重新定起点。
        anchored = false;
        runScreens = 0;
        lastPct = pct;
        return;
      }
      // 正常的跳变。起点之后看过新屏，才把这一段计入总数；
      // 没看过新屏（比如在读过的内容里往前翻）时，这一段的屏数是 0，计进去会把每 1% 的屏数拉偏。
      if (anchored && runScreens > 0) {
        screenSum += runScreens;
        pctSum += delta;
      }
      anchored = true;
      runScreens = 0;
      lastPct = pct;
    }

    // 可见页集合变化时调用。先结算上一屏，再处理百分比，这样每个新屏恰好落在一段里。
    // 集合和当前这一屏相同（顺序不论）时不是翻页：不结算，只处理百分比，
    // 避免一屏被拆成两屏，多算一个速度样本和一个屏数。
    function view(pageIds, pct) {
      if (!Array.isArray(pageIds) || pageIds.length === 0) return;
      const key = pageIds.slice().sort().join('|');
      if (cur && cur.key === key) {
        notePct(pct);
        return;
      }
      settleScreen();
      notePct(pct);
      // 新屏：至少有一个页块是本次加载以来第一次出现。出现时就判定，判完再记入 seen。
      const isNew = pageIds.some((id) => !seen.has(id));
      for (const id of pageIds) seen.add(id);
      cur = { key, isNew, accMs: 0, startedAt: hidden ? null : now() };
    }

    // 计时条件变化时调用（页面不可见、窗口失去焦点、屏幕锁定、电脑休眠，都当作 hidden）。
    // hidden 期间不计时；重复设置同一个值没有效果。
    // at：可选，发生变化的时间点（毫秒时间戳），缺省或不是有限数字时用 now()。
    // 暂停时累计到 at 为止，恢复时从 at 开始计；这样检测到电脑休眠后，可以回溯到休眠前最后一次心跳暂停，再从现在恢复。
    function setHidden(value, at) {
      const next = Boolean(value);
      if (next === hidden) return;
      const t = isNum(at) ? at : now();
      hidden = next;
      if (!cur) return;
      if (hidden) {
        if (cur.startedAt !== null) {
          cur.accMs += Math.max(0, t - cur.startedAt);
          cur.startedAt = null;
        }
      } else if (cur.startedAt === null) {
        cur.startedAt = t;
      }
    }

    // minPerScreen：分钟/页，样本不够时为 null。
    // remainingHours：剩余小时数，速度没有、百分比读不到或累计增量不够时为 null。
    // 剩余时间 = (100 - 当前百分比) * (屏数 / 百分比增量) * 每屏分钟数 / 60。
    function summary(pct) {
      let minPerScreen = null;
      if (samples.length >= PACE.minSamples) minPerScreen = median(samples) / 60;
      let remainingHours = null;
      if (minPerScreen !== null && isNum(pct) && pctSum >= PACE.minPct && screenSum > 0) {
        remainingHours = (Math.max(0, 100 - pct) * (screenSum / pctSum) * minPerScreen) / 60;
      }
      return { minPerScreen, remainingHours };
    }

    // 要持久化的数据。返回副本，调用方改动它不影响内部状态。
    function savedState() {
      return { samples: samples.slice(), screens: screenSum, pct: pctSum };
    }

    return { view, setHidden, summary, saved: savedState };
  }

  // 保留 1 位小数，但整数不显示 ".0"：2.0 显示 2，1.84 显示 1.8，1.96 显示 2，12 显示 12。
  function trimDecimal(value) {
    const text = value.toFixed(1);
    return text.endsWith('.0') ? text.slice(0, -2) : text;
  }

  // 要显示的文字，开头带"，"，接在"当前阅读至37%"后面。
  // 阅读速度和剩余小时数保留 1 位小数，是整数时不显示小数点。
  // 剩余时间不足 1 小时时按分钟显示（分钟数本来就是整数）；四舍五入到 60 分钟时改按小时显示，不出现"60 分钟"。
  // 百分比大于等于 100 时只显示速度那半句。
  function formatPace(summary, pct) {
    const s = summary || {};
    if (!isNum(s.minPerScreen)) return '，阅读速度还在统计。';
    const head = `，目前阅读速度为 ${trimDecimal(s.minPerScreen)} 分钟/页`;
    if (isNum(pct) && pct >= 100) return head + '。';
    if (!isNum(s.remainingHours)) return head + '，剩余时间还在统计。';
    const minutes = Math.round(s.remainingHours * 60);
    // 不显示"0 分钟"，不足 1 分钟按 1 分钟算
    if (minutes < 60) return `${head}，预计还需要 ${Math.max(1, minutes)} 分钟可以阅读完本书。`;
    return `${head}，预计还需要 ${trimDecimal(s.remainingHours)} 小时可以阅读完本书。`;
  }

  globalThis.DraPace = { createPaceTracker, formatPace, PACE };
})();

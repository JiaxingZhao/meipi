// 阅读速度和剩余时间的纯计算逻辑（classic script，不是 module，所以整个文件包在 IIFE 里）。
// 不碰 DOM 和 chrome。pace.js 负责把它接到页面上；测试用 node:vm 读入本文件后取 globalThis.DraPace。
//
// 进度来源：阅读器页脚的全书页码（如"209 / 353"，双栏时取左右两栏里较大的页码），pace.js 读出来后以 { page, total } 交给本文件。
// 这个页码不随窗口宽度和字号变化，所以改窗口大小、开关侧边栏后阅读器重新分页，不会被当成翻了一页。
// 一屏的身份就是它的页脚页码：位置报告来了但页码没变，仍是同一屏，接着计时。
// 页码变了就结算上一屏：前进了 n 页，这一屏的停留时间就是一个样本 [秒数, n]。
// 速度按样本的平均值算（总秒数除以总页数），读书的时间分布偏右，中位数会偏小。
//
// 计时分两种状态：专注（页面可见、窗口有焦点）和离开（页面可见、窗口失去焦点，用户可能在别处记笔记或想事情，也可能在干别的）。
// 页面不可见、屏幕锁定、电脑休眠（hidden）时什么都不计，优先于离开。
// 每一屏分别累计专注和离开的时间，一屏的有效时长 = 专注时长 + 封顶后的离开时长（最多 PACE.maxAwaySecPerScreen 秒）。
//
// 本文件里的 PACE 是权威定义，src/lib/config.js 里有一份参考副本。改动这里的值时，必须同步修改那份。
(function () {
  'use strict';

  const PACE = {
    maxSecPerScreen: 600, // 一屏的有效时长超过它，视为中途离开，这一屏不计
    maxAwaySecPerScreen: 300, // 窗口失去焦点（阅读页仍在屏幕上）的时间，每屏最多算这么多秒：可能在想或记笔记，也可能在干别的
    maxPageStep: 10, // 一次前进的页码超过它，视为跳读，这一屏不计
    windowPages: 60, // 速度按最近这么多页（页脚页码）统计
    maxSamples: 300, // 样本最多保留这么多个
    minSamples: 3, // 样本少于它时不显示速度
    minPages: 10, // 窗口里的页数少于它时不显示剩余时间
  };

  const SAVED_VERSION = 2; // 存储格式的版本，旧格式（没有 v 字段、或者不是这个值）整个作废

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function isPosInt(v) {
    return Number.isSafeInteger(v) && v > 0;
  }

  // 位置必须是 { page, total }：都是正整数，页码不超过总页数。其他一律当作读不到。
  function validPos(pos) {
    return Boolean(pos) && typeof pos === 'object' && isPosInt(pos.page) && isPosInt(pos.total) && pos.page <= pos.total;
  }

  // 样本窗口：最多 maxSamples 个；去掉最旧的一个之后页数合计仍然不少于 windowPages 时，就去掉它，重复。
  // 保证窗口里至少留一个样本。新样本追加之后、读入存储数据之后都用它。
  function trimWindow(samples) {
    let pages = 0;
    for (const s of samples) pages += s[1];
    let drop = 0;
    while (samples.length - drop > 1 && (samples.length - drop > PACE.maxSamples || pages - samples[drop][1] >= PACE.windowPages)) {
      pages -= samples[drop][1];
      drop += 1;
    }
    if (drop > 0) samples.splice(0, drop);
  }

  // 从存储里读出来的数据不可信：格式不对、版本不是 2 的整个作废（按空处理），样本必须是两个有限正数组成的数组，
  // 不合格的丢掉，过多的从旧的那头截掉。
  function cleanSaved(saved) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const samples = [];
    if (s.v === SAVED_VERSION && Array.isArray(s.samples)) {
      for (const item of s.samples) {
        if (Array.isArray(item) && item.length === 2 && isNum(item[0]) && item[0] > 0 && isNum(item[1]) && item[1] > 0) {
          samples.push([item[0], item[1]]);
        }
      }
    }
    trimWindow(samples);
    return { samples };
  }

  // now：返回毫秒数的函数，测试里注入假时钟。saved：存储里读出的 { v: 2, samples: [[秒数, 页数], ...] }，可以为空。
  function createPaceTracker({ now = Date.now, saved } = {}) {
    const samples = cleanSaved(saved).samples; // [[秒数, 页数], ...]，最旧的在前

    // 下面这些只在本次页面加载内有效，不持久化。
    let hidden = false;
    let away = false; // 窗口失去焦点，但阅读页还在屏幕上
    // 当前这一屏：{ page, total, focusMs, awayMs, startedAt }。startedAt 为 null 表示计时暂停（hidden）。
    // 新的一屏开始时沿用当前的 hidden、away 状态。
    let cur = null;

    // 把计时起点到 t 之间的时间记进当前这一屏：away 时记进离开时长，否则记进专注时长。t 早于起点时记 0，不出现负数。
    // 暂停（hidden）期间 startedAt 为 null，两个都不累计。
    function accrue(t) {
      if (!cur || cur.startedAt === null) return;
      const ms = Math.max(0, t - cur.startedAt);
      if (away) cur.awayMs += ms;
      else cur.focusMs += ms;
    }

    // 这一屏的有效时长（秒）：专注时长加封顶后的离开时长。
    function effectiveSec(screen) {
      return screen.focusMs / 1000 + Math.min(screen.awayMs / 1000, PACE.maxAwaySecPerScreen);
    }

    function addSample(sec, pages) {
      // 保留 1 位小数；不到 0.05 秒的快速翻过记成 0.1，存储里的样本必须是正数。
      samples.push([Math.max(0.1, Math.round(sec * 10) / 10), pages]);
      trimWindow(samples);
    }

    // 处理新读到的位置，null 或不合格时什么都不做，当前这一屏接着计时。
    // 页码和总页数都没变：还是同一屏（重新分页、页脚还没更新），不结算。
    // 否则结算上一屏：总页数变了、没有前进（往回翻）、前进得太多（跳读）、有效时长超过上限（中途离开）、
    // 有效时长为 0（没有计到时间）时不记样本；然后从新位置开始计新的一屏。
    function view(pos) {
      if (!validPos(pos)) return;
      if (cur && cur.page === pos.page && cur.total === pos.total) return;
      if (cur) {
        accrue(now());
        cur.startedAt = null;
        const advance = pos.page - cur.page;
        if (pos.total === cur.total && advance > 0 && advance <= PACE.maxPageStep) {
          const sec = effectiveSec(cur);
          if (sec > 0 && sec <= PACE.maxSecPerScreen) addSample(sec, advance);
        }
      }
      cur = { page: pos.page, total: pos.total, focusMs: 0, awayMs: 0, startedAt: hidden ? null : now() };
    }

    // 计时条件变化时调用（页面不可见、屏幕锁定、电脑休眠，都当作 hidden）。
    // hidden 期间专注和离开都不计时；重复设置同一个值没有效果。
    // at：可选，发生变化的时间点（毫秒时间戳），缺省或不是有限数字时用 now()。
    // 暂停时累计到 at 为止，恢复时从 at 开始计；这样检测到电脑休眠后，可以回溯到休眠前最后一次心跳暂停，再从现在恢复。
    function setHidden(value, at) {
      const next = Boolean(value);
      if (next === hidden) return;
      const t = isNum(at) ? at : now();
      hidden = next;
      if (!cur) return;
      if (hidden) {
        accrue(t);
        cur.startedAt = null;
      } else if (cur.startedAt === null) {
        cur.startedAt = t;
      }
    }

    // 窗口焦点变化时调用：value 为 true 表示窗口失去焦点、但阅读页还在屏幕上（没有 hidden）。
    // 和 setHidden 平行：at 可选，缺省或不是有限数字时用 now()；重复设置同一个值没有效果；
    // at 早于这一段计时的开始时，按这一段的开始算（不会把已经记过的时间再记一遍）。
    // 在 hidden 期间改变 away 只改状态，不累计；恢复计时后按当时的 away 状态记。
    function setAway(value, at) {
      const next = Boolean(value);
      if (next === away) return;
      const t = isNum(at) ? at : now();
      accrue(t); // 到 t 为止的时间按改变之前的状态记
      if (cur && cur.startedAt !== null) cur.startedAt = Math.max(cur.startedAt, t);
      away = next;
    }

    // minPerScreen：分钟/页（页指一屏），样本数不够时为 null，是窗口里每个样本秒数的平均值。
    // remainingHours：剩余小时数 = (总页数 - 当前页码) x (窗口里总秒数 / 总页数) / 3600；窗口里的页数不够或者没有当前位置时为 null。
    // done：当前位置已经是最后一页。
    // secs、pages、n：窗口里的总秒数、总页数、样本数，调试用。
    function summary() {
      let secs = 0;
      let pages = 0;
      for (const [s, p] of samples) {
        secs += s;
        pages += p;
      }
      const n = samples.length;
      const minPerScreen = n >= PACE.minSamples ? secs / n / 60 : null;
      let remainingHours = null;
      if (pages >= PACE.minPages && pages > 0 && cur) {
        remainingHours = (Math.max(0, cur.total - cur.page) * (secs / pages)) / 3600;
      }
      const done = Boolean(cur) && cur.page >= cur.total;
      return { minPerScreen, remainingHours, done, secs, pages, n };
    }

    // 要持久化的数据。返回副本，调用方改动它不影响内部状态。
    function savedState() {
      return { v: SAVED_VERSION, samples: samples.map((s) => [s[0], s[1]]) };
    }

    return { view, setHidden, setAway, summary, saved: savedState };
  }

  // 保留 1 位小数，但整数不显示 ".0"：2.0 显示 2，1.84 显示 1.8，1.96 显示 2，12 显示 12。
  function trimDecimal(value) {
    const text = value.toFixed(1);
    return text.endsWith('.0') ? text.slice(0, -2) : text;
  }

  // 要显示的文字，开头带"，"，接在"当前阅读至37%"后面。
  // 阅读速度和剩余小时数保留 1 位小数，是整数时不显示小数点。
  // 剩余时间不足 1 小时时按分钟显示（分钟数本来就是整数）；四舍五入到 60 分钟时改按小时显示，不出现"60 分钟"。
  // 已经读到最后一页（summary.done）时只显示速度那半句。
  function formatPace(summary) {
    const s = summary || {};
    if (!isNum(s.minPerScreen)) return '，阅读速度还在统计。';
    const head = `，目前阅读速度为 ${trimDecimal(s.minPerScreen)} 分钟/页`;
    if (s.done === true) return head + '。';
    if (!isNum(s.remainingHours)) return head + '，剩余时间还在统计。';
    const minutes = Math.round(s.remainingHours * 60);
    // 不显示"0 分钟"，不足 1 分钟按 1 分钟算
    if (minutes < 60) return `${head}，预计还需要 ${Math.max(1, minutes)} 分钟可以阅读完本书。`;
    return `${head}，预计还需要 ${trimDecimal(s.remainingHours)} 小时可以阅读完本书。`;
  }

  globalThis.DraPace = { createPaceTracker, formatPace, PACE };
})();

// 调试日志：侧边栏按时间记下翻页、页加载、补齐判断、请求等事件，一键复制成纯文本，粘贴给 AI 看先后顺序。
// 纯函数，不碰 DOM 和 chrome，时间由调用方注入，全部可以在 node 里单测。
//
// 日志里不放书的正文、提示词和模型输出：只记 id、数量、字数、耗时和错误文字。
// 整理成文字时还会把已知的 API key 和形如 sk- 开头的串替换掉（redactSecrets），作为最后一道保险。
//
// 事件类型和字段（at 和 type 由 add 自动加上）：
//   flip           翻页：seq、first、chapters、pageIds、known、reason、ready、paragraphs、pending、queued、blocked、previousReady
//   ready          翻页后可见页上的段落都分析好了：seq、ms、chapters
//   pages          页加载：chapterId、count、added、removed、pageIds、source
//   refill         补齐判断：analyze、reason、reasonText、force、chapters、screen、ahead、leadPages、leadChars、targetScreens、targetChars、
//                  hold、holding、free、held、blocked、blockedPageIds；没有判断时是 skipped（原因）和 force
//   round-start    一轮分析开始（来自 analyzer）：chapterId、candidates、held、includeTrailing、holdLastPage、supplement、batches
//   round-end      一轮分析结束：chapterId、error
//   request-start  请求发出（来自 analyzer，侧边栏另加 visiblePageCount）：kind、chapterId、paragraphIds、pageIds、chars、contextChars、supplement、sections
//   request-end    请求结束：kind、chapterId、ms、paragraphs、chars、contextChars、usage、ok、error、sections、tops、results
//   judge          书籍判断：phase（existing、request、done、fail）、suitable、kind、error、ms
//   action         操作：name、detail，可选 tally
//   error          错误：chapterId、text，可选 tally
// 操作和错误都可以带 tally：分类计数用的一小段文字（比如"拿不到快照"是什么事件触发的）。
// 连续的同一件事合并成一条（见 createTraceLog），判断是不是同一件事时不看 tally；
// 合并后的那条另有 repeat（一共几次）、lastAt（最后一次的时间），带过 tally 的还有 tallies（按 tally 分别计数），没有 tally 字段。

// 只有操作和错误会合并：同一件事反复失败时（比如一直拿不到快照）不至于把日志挤满。
// 翻页、请求这些事件各有自己的序号或耗时，合并了反而看不出先后。
const MERGE_TYPES = new Set(['action', 'error']);
const META_KEYS = new Set(['at', 'repeat', 'lastAt', 'tally', 'tallies']);
const NO_TALLY = '未注明'; // 合并的几次里有的带 tally、有的不带时，不带的记在这一项下

// 除了时间、合并计数和 tally，类型和其余字段都相同。字段值只比较字符串、数字这类简单值，操作和错误的字段都是这样。
function sameEvent(a, b) {
  if (a.type !== b.type) return false;
  const keysA = Object.keys(a).filter((k) => !META_KEYS.has(k));
  const keysB = Object.keys(b).filter((k) => !META_KEYS.has(k));
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

const tallyOf = (e) => (typeof e.tally === 'string' && e.tally.trim() ? e.tally.trim() : null);

// 合并时的分类计数：[[tally, 次数], ...]，按第一次出现的先后排。这一串里都没带过 tally 时返回 null。
function mergedTallies(last, entry) {
  const next = tallyOf(entry);
  let pairs;
  if (Array.isArray(last.tallies)) pairs = last.tallies.map(([k, n]) => [k, n]);
  else if (tallyOf(last) || next) pairs = [[tallyOf(last) || NO_TALLY, last.repeat || 1]];
  else return null;
  const key = next || NO_TALLY;
  const hit = pairs.find((p) => p[0] === key);
  if (hit) hit[1] += 1;
  else pairs.push([key, 1]);
  return pairs;
}

// 环形缓冲：超过 max 条时丢掉最旧的。
//   add(type, data)  记一条，返回这一条。操作和错误如果和上一条是同一件事（除了 tally 都相同），不新增，
//                    而是把上一条换成 repeat 加一、lastAt 改成现在、tallies 加上这一次的新对象，返回它；
//                    之前 list() 拿到的副本不受影响。
//   clear()          清空，丢弃计数和起始时间一起重置
//   list()           全部记录（副本），从早到晚
//   dropped()        清空以来因为超过上限丢掉了几条
//   since()          创建或上次清空的时间
export function createTraceLog({ max = 300, now = () => Date.now() } = {}) {
  const limit = Number.isInteger(max) && max > 0 ? max : 300;
  let entries = [];
  let lost = 0;
  let start = now();
  return {
    add(type, data) {
      const entry = { at: now(), type, ...(data && typeof data === 'object' ? data : {}) };
      delete entry.repeat;
      delete entry.lastAt;
      delete entry.tallies;
      if (tallyOf(entry)) entry.tally = tallyOf(entry);
      else delete entry.tally;
      const last = entries[entries.length - 1];
      if (last && MERGE_TYPES.has(type) && sameEvent(last, entry)) {
        const merged = { ...last, repeat: (last.repeat || 1) + 1, lastAt: entry.at };
        const tallies = mergedTallies(last, entry);
        delete merged.tally;
        if (tallies) merged.tallies = tallies;
        entries[entries.length - 1] = merged;
        return merged;
      }
      entries.push(entry);
      if (entries.length > limit) {
        const over = entries.length - limit;
        entries.splice(0, over);
        lost += over;
      }
      return entry;
    },
    clear() {
      entries = [];
      lost = 0;
      start = now();
    },
    list: () => entries.slice(),
    dropped: () => lost,
    since: () => start,
  };
}

function toSet(v) {
  return v instanceof Set ? v : new Set(Array.isArray(v) ? v : []);
}

// 可见页上的段落分析好了没有。
//   paragraphs：这一章的全部段落（含标题）。
//   open：selectCandidates(..., { includeTrailing: true }) 的结果，也就是还没分析、失败次数没用完、不是半截开头的正文段落。
//   send：selectCandidates(..., { includeTrailing: false }) 的结果，比 open 少半截结尾（最后一段可能还没加载完，现在发不了）。
//   queued：analyzer.getQueued 的 Set，这一轮已经排上或正在请求的段落 id。
//   visiblePageIds：可见页，数组或 Set。
// 返回 { paragraphs, pending, queued, blocked }，都是可见页上的正文段落数（段落的 pageIds 和可见页有交集就算，标题不算）：
//   paragraphs：全部；pending：其中还没分析的（在 open 里）；
//   queued：pending 里已经排上或正在请求的（一轮结束前，已经分析好的段落还留在 queued 里，所以只数还没分析的）；
//   blocked：pending 里是半截结尾、又没有排上的，现在发不了（在 open 不在 send 里）。queued 和 blocked 不重叠。
// 多章时由调用方按章调用再相加。
export function visibleProgress(paragraphs, open, send, queued, visiblePageIds) {
  const visible = toSet(visiblePageIds);
  const openIds = new Set((Array.isArray(open) ? open : []).map((p) => p.id));
  const sendIds = new Set((Array.isArray(send) ? send : []).map((p) => p.id));
  const queuedIds = toSet(queued);
  const out = { paragraphs: 0, pending: 0, queued: 0, blocked: 0 };
  for (const p of Array.isArray(paragraphs) ? paragraphs : []) {
    if (!p || p.kind !== 'text') continue;
    const pageIds = Array.isArray(p.pageIds) ? p.pageIds : [];
    if (!pageIds.some((id) => visible.has(id))) continue;
    out.paragraphs += 1;
    if (!openIds.has(p.id)) continue;
    out.pending += 1;
    if (queuedIds.has(p.id)) out.queued += 1;
    else if (!sendIds.has(p.id)) out.blocked += 1;
  }
  return out;
}

// 根据日志里的翻页（flip）和就绪（ready）事件统计。entries 是 list() 的结果，now 是现在的时间（毫秒）。
// 一次翻页的 seq 和它对应的就绪事件的 seq 相同，按 seq 配对；对应的翻页已经不在日志里（超过上限被丢掉，或者清空过）的就绪事件不算。
// first 为 true 的翻页是打开侧边栏或换书之后的第一个位置，不是读者翻页，不计入统计。
// ready 不为 true 的翻页都算翻到时没分析好，包括翻到时页数据或分析记录还没载入（known 为 false）的。
// 返回：
//   flips：翻页次数
//   readyAtFlip：翻到时已经分析好的次数
//   notReadyAtFlip：翻到时没分析好的次数，等于下面 becameReady、abandoned、stillWaiting 之和
//   noData：notReadyAtFlip 里翻到时页数据或分析记录还没载入的次数
//   becameReady：翻到时没分析好、后来分析好了的次数
//   avgSeconds、maxSeconds：这些次数里从翻页到分析好的平均秒数和最长秒数，没有时是 null
//   abandoned：没等到分析好又翻走了的次数（之后还有别的翻页事件，而且没有它的就绪事件）
//   stillWaiting：到现在还没分析好的次数（日志里最后的翻页，没有就绪事件）
//   waitingSeconds：stillWaiting 里等得最久的已经等了几秒，没有时是 null
export function flipStats(entries, now) {
  const list = Array.isArray(entries) ? entries : [];
  const readyBySeq = new Map();
  for (const e of list) {
    if (e && e.type === 'ready' && Number.isFinite(e.seq)) readyBySeq.set(e.seq, e);
  }
  const stats = {
    flips: 0,
    readyAtFlip: 0,
    notReadyAtFlip: 0,
    noData: 0,
    becameReady: 0,
    avgSeconds: null,
    maxSeconds: null,
    abandoned: 0,
    stillWaiting: 0,
    waitingSeconds: null,
  };
  const seconds = [];
  list.forEach((e, i) => {
    if (!e || e.type !== 'flip' || e.first === true) return;
    stats.flips += 1;
    if (e.ready === true) {
      stats.readyAtFlip += 1;
      return;
    }
    stats.notReadyAtFlip += 1;
    if (e.known === false) stats.noData += 1;
    const ready = readyBySeq.get(e.seq);
    if (ready) {
      const ms = Number.isFinite(ready.ms) ? ready.ms : ready.at - e.at;
      seconds.push(Math.max(0, ms) / 1000);
      return;
    }
    if (list.slice(i + 1).some((x) => x && x.type === 'flip')) {
      stats.abandoned += 1;
      return;
    }
    stats.stillWaiting += 1;
    const waited = Math.max(0, (Number.isFinite(now) ? now : e.at) - e.at) / 1000;
    if (stats.waitingSeconds === null || waited > stats.waitingSeconds) stats.waitingSeconds = waited;
  });
  stats.becameReady = seconds.length;
  if (seconds.length > 0) {
    stats.avgSeconds = seconds.reduce((a, b) => a + b, 0) / seconds.length;
    stats.maxSeconds = Math.max(...seconds);
  }
  return stats;
}

// ---------- 整理成文字 ----------

const pad = (n, width = 2) => String(n).padStart(width, '0');

// 本地时间 HH:MM:SS.mmm
export function clockText(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// 本地时间 YYYY-MM-DD HH:MM:SS
export function dateTimeText(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const SECRET_MASK = '[已隐藏]';

// 把 secrets 里的串（长度不到 6 的忽略，免得误伤）和形如 sk-xxxxxx 的串替换成 [已隐藏]。
export function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const s of Array.isArray(secrets) ? secrets : []) {
    if (typeof s === 'string' && s.trim().length >= 6) out = out.split(s.trim()).join(SECRET_MASK);
  }
  return out.replace(/\bsk-[A-Za-z0-9*_-]{6,}/g, SECRET_MASK);
}

// 一行里放不下的内容截短：空白合成一个空格，按码点截断。
function clip(value, max = 200) {
  const chars = Array.from(String(value).replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

const num = (v) => (Number.isFinite(v) ? String(v) : '-');
const text = (v) => (typeof v === 'string' && v.trim() ? clip(v) : '-');
const secs = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-');

// 长列表只写前几个和总数，如 "a, b … 共 9 页"。
function listText(list, unit, shown) {
  if (!Array.isArray(list)) return '-';
  if (list.length === 0) return '无';
  if (list.length <= shown) return list.map((x) => clip(x, 60)).join(', ');
  return `${list.slice(0, shown).map((x) => clip(x, 60)).join(', ')} … 共 ${list.length} ${unit}`;
}

const chaptersText = (list) => (Array.isArray(list) && list.length > 0 ? list.map((x) => clip(x, 60)).join('、') : '-');

const KIND_NAMES = { batch: '批次', section: '小节重点', checklist: '清单' };
const kindName = (kind) => KIND_NAMES[kind] || text(kind);

const SKIPPED_REASONS = {
  'no-pages': '可见页所在的章还没有页数据，等页数据到了再判断',
};

const LABELS = {
  flip: '翻页',
  ready: '就绪',
  pages: '页加载',
  refill: '补齐判断',
  'round-start': '本轮开始',
  'round-end': '本轮结束',
  'request-start': '请求开始',
  'request-end': '请求结束',
  judge: '书籍判断',
  action: '操作',
  error: '错误',
};

function flipText(e) {
  const head = `#${num(e.seq)} 章 ${chaptersText(e.chapters)}，可见页 ${listText(e.pageIds, '页', 2)}；`;
  let body;
  if (e.first === true) {
    body = '这是打开侧边栏或换书后的第一个位置，不计入翻页统计';
  } else if (e.known === false) {
    body = e.reason === 'session' ? '这一章的分析记录还没载入，等载入后再判断' : '页数据还没到，等页数据到了再判断';
  } else if (e.ready === true) {
    body = `可见页上的正文 ${num(e.paragraphs)} 段，已全部分析好`;
  } else {
    const rest = Math.max(0, (e.pending || 0) - (e.queued || 0) - (e.blocked || 0));
    body =
      `可见页上的正文 ${num(e.paragraphs)} 段，没分析好 ${num(e.pending)} 段` +
      `（已排上 ${num(e.queued)} 段，半截结尾暂时发不了 ${num(e.blocked)} 段，还没排上 ${rest} 段）`;
  }
  return head + body + (e.previousReady === false ? '；上一次翻页的内容还没分析好就又翻了' : '');
}

function refillText(e) {
  if (e.skipped) return `没有判断：${SKIPPED_REASONS[e.skipped] || text(e.skipped)}${e.force ? '（强制）' : ''}`;
  const reason = e.reasonText ? `${e.reasonText}（${text(e.reason)}）` : text(e.reason);
  return (
    `${e.analyze ? '分析' : '不分析'}，${reason}；章 ${chaptersText(e.chapters)}；` +
    `一屏 ${num(e.screen)} 页，当前屏后面已加载 ${num(e.ahead)} 页，连续分析好 ${num(e.leadPages)} 页 ${num(e.leadChars)} 字` +
    `（目标 ${num(e.targetScreens)} 屏且 ${num(e.targetChars)} 字）；` +
    `没分析的页：可发 ${num(e.free)} 页，留后 ${num(e.held)} 页，半截结尾发不了 ${num(e.blocked)} 页（${listText(e.blockedPageIds, '页', 2)}）；` +
    `留后 ${e.hold ? '是' : '否'}${e.holding ? '，最后一页留作后文' : ''}${e.force ? '，强制' : ''}`
  );
}

function pagesText(e) {
  const added = Number.isFinite(e.added) && e.added !== e.count ? `，其中新增 ${e.added} 页` : '';
  const removed = e.removed > 0 ? `，重新分页删掉旧页 ${e.removed} 页` : '';
  const source = e.source === 'snapshot' ? '（快照）' : e.source === 'message' ? '（页消息）' : '';
  return `章 ${text(e.chapterId)} 到 ${num(e.count)} 页（${listText(e.pageIds, '页', 2)}）${added}${removed}${source}`;
}

function requestStartText(e) {
  const count = Array.isArray(e.paragraphIds) ? e.paragraphIds.length : 0;
  const parts = [`${kindName(e.kind)}：章 ${text(e.chapterId)}`];
  if (count > 0) parts.push(`${count} 段（${listText(e.paragraphIds, '段', 3)}），${num(e.chars)} 字`);
  if (e.contextChars > 0) parts.push(`后文 ${e.contextChars} 字`);
  if (Array.isArray(e.pageIds) && e.pageIds.length > 0) parts.push(`涉及页 ${listText(e.pageIds, '页', 2)}`);
  if (Number.isFinite(e.visiblePageCount)) parts.push(`其中 ${e.visiblePageCount} 页是当前可见页`);
  if (e.supplement === true) parts.push('补充轮');
  if (e.sections > 0) parts.push(`列出 ${e.sections} 个小节`);
  return parts.join('，');
}

function requestEndText(e) {
  const u = e.usage && typeof e.usage === 'object' ? e.usage : {};
  const parts = [`${kindName(e.kind)}：章 ${text(e.chapterId)}`, e.ok ? '成功' : '失败'];
  if (e.error) parts[1] += `（${text(e.error)}）`;
  parts.push(`耗时 ${secs(e.ms)} 秒`);
  parts.push(`写入结果 ${num(e.results)} 段`);
  if (e.sections > 0 || e.tops > 0) parts.push(`小节 ${num(e.sections)} 个、重点句 ${num(e.tops)} 句`);
  parts.push(`输入命中 ${num(u.promptHit)} 未命中 ${num(u.promptMiss)}，输出 ${num(u.completion)}${u.reasoning > 0 ? `（思考 ${u.reasoning}）` : ''}`);
  return parts.join('，');
}

function judgeText(e) {
  if (e.phase === 'existing') return '这本书以前分析过，记为适合，不发判断请求';
  if (e.phase === 'request') return '发出判断请求';
  if (e.phase === 'done') return `判断完成：${e.suitable ? '适合' : '不适合'}${e.kind ? `（${text(e.kind)}）` : ''}，耗时 ${secs(e.ms)} 秒`;
  if (e.phase === 'fail') return `判断失败：${text(e.error)}，耗时 ${secs(e.ms)} 秒`;
  return text(e.phase);
}

// 每种事件各有自己的写法，只写认识的字段，缺的字段写 -。不认识的类型退回成一行紧凑的 json。
function eventText(e) {
  switch (e.type) {
    case 'flip':
      return flipText(e);
    case 'ready':
      return `第 ${num(e.seq)} 次翻页的可见页已全部分析好，距翻页 ${secs(e.ms)} 秒`;
    case 'pages':
      return pagesText(e);
    case 'refill':
      return refillText(e);
    case 'round-start':
      return (
        `章 ${text(e.chapterId)}，发 ${num(e.candidates)} 段，分 ${num(e.batches)} 批` +
        `${e.supplement > 0 ? `（含补充轮 ${e.supplement} 段）` : ''}，留后 ${num(e.held)} 段` +
        `（这一轮${e.holdLastPage ? '允许' : '不'}留后${e.includeTrailing ? '，包含半截结尾' : ''}）`
      );
    case 'round-end':
      return `章 ${text(e.chapterId)}，${e.error ? `出错：${text(e.error)}` : '正常结束'}`;
    case 'request-start':
      return requestStartText(e);
    case 'request-end':
      return requestEndText(e);
    case 'judge':
      return judgeText(e);
    case 'action':
      return `${text(e.name)}${e.detail ? `：${text(e.detail)}` : ''}`;
    case 'error':
      return `${e.chapterId ? `章 ${text(e.chapterId)}：` : ''}${text(e.text)}`;
    default: {
      const { at, type, ...rest } = e;
      return clip(JSON.stringify(rest), 200);
    }
  }
}

function statsText(s) {
  if (!s || s.flips === 0) return '翻页 0 次（日志里没有翻页记录）';
  let out = `翻页 ${s.flips} 次：翻到时已分析好 ${s.readyAtFlip} 次，没分析好 ${s.notReadyAtFlip} 次`;
  const detail = [];
  if (s.becameReady > 0) detail.push(`${s.becameReady} 次之后分析好，平均 ${s.avgSeconds.toFixed(1)} 秒、最长 ${s.maxSeconds.toFixed(1)} 秒`);
  if (s.abandoned > 0) detail.push(`${s.abandoned} 次没等到就又翻走了`);
  if (s.stillWaiting > 0) detail.push(`${s.stillWaiting} 次到现在还没分析好（已等 ${s.waitingSeconds.toFixed(1)} 秒）`);
  if (s.noData > 0) detail.push(`${s.noData} 次翻到时页数据或分析记录还没载入`);
  if (detail.length > 0) out += `（其中 ${detail.join('；')}）`;
  return out;
}

// 整理成一段纯文本：header（每项一行），统计一句，时间线（每条事件一行，从早到晚）。
//   header：字符串数组。
//   entries：createTraceLog 的 list()。
//   stats：flipStats 的结果，不传时按 entries 和 now 现算。
//   now：现在的时间（毫秒）。
//   secrets：要从整段文字里替换掉的串（API key），见 redactSecrets。
// 每条事件一行：HH:MM:SS.mmm  +和上一条的间隔秒数  [类型] 内容，第一条的间隔是 +0.0s。
// 合并过的事件（repeat 大于 1）行尾写"连续 N 次，最后一次在几点"，有分类计数时接着写每类几次；
// 下一条的间隔从最后一次算起。没合并、带 tally 的事件行尾写"（tally）"。
export function formatTrace({ header = [], entries = [], stats, now = Date.now(), secrets = [] } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const lines = [...(Array.isArray(header) ? header : []).map((x) => clip(x, 400)), '', statsText(stats || flipStats(list, now)), '', '时间线（从早到晚）：'];
  if (list.length === 0) lines.push('（没有记录）');
  let prev = null;
  for (const e of list) {
    const gap = prev === null ? 0 : (e.at - prev) / 1000;
    const repeated = e.repeat > 1 && Number.isFinite(e.lastAt);
    prev = repeated ? e.lastAt : e.at;
    const label = LABELS[e.type] || text(e.type);
    lines.push(`${clockText(e.at)}  +${gap.toFixed(1)}s  [${label}] ${eventText(e)}${mergeTail(e, repeated)}`);
  }
  return redactSecrets(lines.join('\n'), secrets);
}

function mergeTail(e, repeated) {
  if (!repeated) return typeof e.tally === 'string' && e.tally.trim() ? `（${clip(e.tally, 60)}）` : '';
  const counts = Array.isArray(e.tallies)
    ? e.tallies
        .filter((p) => Array.isArray(p) && p.length === 2)
        .map(([k, n]) => `${clip(k, 60)} ${num(n)} 次`)
        .join('，')
    : '';
  return `（连续 ${e.repeat} 次，最后一次 ${clockText(e.lastAt)}${counts ? `；${counts}` : ''}）`;
}

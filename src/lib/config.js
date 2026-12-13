// 全局常量。侧边栏、analyzer、测试共用这一份。
// content.js 是 classic script，不能 import 本文件，
// 所以存储 key 前缀、消息类型名、页块 id 正则、遮罩和竖条的样式在 content.js 里各有一份副本。
// 改动这里的这些值时，必须同步修改 content.js 里对应的常量。
// 划线的颜色、线型、线宽没有副本：它们只在 src/content/line-style.js 里定义（globalThis.DraLineStyle），
// content.js、侧边栏、阅读页图例都从那里读。其中划线类型的 id（claim、method、fact）是下面 MARK_TYPE_IDS 的副本，
// 配色方案的 id 存在设置的 lineScheme 里，默认值要在 line-style.js 的 SCHEME_IDS 里。
// 阅读页图例（src/content/legend.js）的 LEGEND_ITEMS 还带着下面 MARK_TYPES 里类型名的副本，改名时一并修改，测试里有对照。
// 选句（src/content/mark-select.js）带着下面 LABELS 的 id 和顺序（core、evidence、example 先选）的副本，
// 以及 heading、exercise 这两个 id（小标题和练习题不是正文论述，不计入划线预算）、
// 默认划线比例（DEFAULT_SETTINGS.markRatio）的副本，改动时一并修改，测试里有对照。
// 书籍信息各字段的字符数上限（下面的 BOOK_INFO_LIMITS）在 content.js 里有副本 BOOK_INFO_MAX，
// 其中简介的上限在 static-pages.js 里还有一份 INTRO_MAX，改动时一并修改，测试里有对照。
// 阅读速度相关的两个 classic script 也是同样的情况：
// 下面的 PACE 是 pace-core.js 里 PACE 的参考副本，以 pace-core.js 为准；
// pace.js 里的存储 key 前缀是 paceKey 的副本。改动时必须同步。

// 存储 key。所有 key 都以 STORAGE_PREFIX 开头。
export const STORAGE_PREFIX = 'dra:v1:';
export const SETTINGS_KEY = STORAGE_PREFIX + 'settings';

// 一本书的阅读速度记录，值是 { v: 2, samples: [[秒数, 页数], ...] }：
// samples 是最近若干屏的样本，每个样本是一屏的停留秒数和这一屏前进的页脚页码数，最旧的在前。
// v 不是 2 的旧格式读出来按空处理。只给 pace.js 读写，侧边栏不用。
export function paceKey(bookKey) {
  return `${STORAGE_PREFIX}pace:${bookKey}`;
}

// 一本书的术语缓存，整本书一份。值是 { items: [{ term, explain, chapterId, at, aliases? }] }，按加入的先后排列，
// aliases 是同一个术语在书里的其他写法（v0.27 起，没有别名时不带这个字段），
// 超过 ANALYZE.maxTerms 时丢弃最旧的。analyzer 读写，侧边栏通过 analyzer.terms() 看。
export function termsKey(bookKey) {
  return `${STORAGE_PREFIX}terms:${bookKey}`;
}

// 一章里读者已经看过的段落 id（字符串数组）。每次位置更新时由侧边栏并入，是阅读记录，不是分析结果，
// 所以"清除本章缓存"不清它。"本章"要点页只显示看过的段落里的要点，阅读器预加载但还没读到的不显示。
export function seenKey(bookKey, chapterId) {
  return `${STORAGE_PREFIX}seen:${bookKey}:${chapterId}`;
}

// 一本书的按书记录，值是 { auto, judge }（整理方式见 src/lib/suitability.js 的 normalizeBookRecord）：
// auto 是用户在这本书上手动设的自动分析开关（true、false，没设过是 null），judge 是第一次打开这本书时判断
// 适不适合逐段分析的结果（还没判断过是 null）。是书的属性，不是分析结果，所以"清除本章缓存"不清它。
export function bookStateKey(bookKey) {
  return `${STORAGE_PREFIX}book:${bookKey}`;
}

export function sessionKey(bookKey, chapterId) {
  return `${STORAGE_PREFIX}session:${bookKey}:${chapterId}`;
}

// result key 的值是 { [段落id]: { start, end, label, skippable, batch, spans } }，只给内容脚本画高亮用。
// spans 是模型给出的候选划线句 [[start, end, type, level], ...]，start 和 end 是字节 offset，
// type 是 MARK_TYPE_IDS 之一，决定画哪种线型（缺失或未知时按 claim 处理）；
// level 是重要度 1、2、3（缺失或未知时按 2 处理），3 级用单独的颜色画。
// 3 级是小节重点（一节通常 1 句、最多 2 句），小节结束后才由模型给出，写结果时改的是已经存下的 spans。
// 实际画哪些候选由 src/content/mark-select.js 按设置里的 markRatio 选出，不是全部都画。
// batch 是这个结果由这一章的第几次成功请求写入的，选句按批分组；旧结果可能没有这个字段。
export function resultKey(bookKey, chapterId) {
  return `${STORAGE_PREFIX}result:${bookKey}:${chapterId}`;
}

// 内容脚本与侧边栏之间的消息类型。
export const MSG = {
  PAGES: 'dra:pages', // 内容脚本 -> 侧边栏：{ type, book, pages }
  POSITION: 'dra:position', // 内容脚本 -> 侧边栏：{ type, book, chapterId, visiblePageIds }
  SNAPSHOT: 'dra:snapshot', // 侧边栏 -> 内容脚本，返回 { book, pages, position, staticPages, bookInfo }，staticPages、bookInfo 没有时为 null
  EXPORT: 'dra:export', // 侧边栏 -> 内容脚本，触发样本下载
  PING: 'dra:ping', // 侧边栏 -> 内容脚本，返回 { ok: true }
  STATIC_PAGES: 'dra:static-pages', // 内容脚本 -> 侧边栏：{ type, book, pages }，pages 是阅读器的全书页码表（侧边栏要再校验）
  BOOK_INFO: 'dra:book-info', // 内容脚本 -> 侧边栏：{ type, book, info }，info 是 { title, author, category, intro }（侧边栏要再校验）
};

// 书籍信息（MSG.BOOK_INFO 里的 info）各字段的字符数上限：内容脚本整理消息、侧边栏再校验时都按它截断。
export const BOOK_INFO_LIMITS = { title: 200, author: 100, category: 50, intro: 500 };

// 页块 id 的格式：<章节id>-<起始偏移>-<页顶像素>
export const PAGE_ID_RE = /^(.+?\.x?html)-(\d+)-(\d+)$/;

// 分段阈值。字数类阈值以字号的倍数计，字节类阈值以 offset 字节计。
export const SEGMENT = {
  lineYTolerance: 2, // 相邻两字 y 差不超过它就算同一行
  indentChars: 1.5, // 首字比页左边距多出这么多个字宽，算首行缩进
  shortLineChars: 1.5, // 行末比页右边缘短这么多个字宽，算短行
  fontSizeDelta: 0.5, // 字号差超过它算字号变化；段落均值比正文大这么多算标题
  pageContiguityBytes: 400, // 相邻两页的 offset 间隔不超过它算连续
};

// 切句阈值，字数按字符计。
// 划线以句子级的单元为单位，读者会单独看一个被划线的单元，所以切出来的单元必须单独读得懂。
// 以前 maxChars 是 40，普通长度的句子也会在逗号处被切开，模型只划了后半句（比如"这是一条交易规律。"），
// 单独看读不懂。现在只有特别长的句子才切，切开之后也不留太短的半句。
export const SENTENCE = {
  // 句子（到句号、问号、叹号为止，分号不算句末）超过这个字数，才切成几块：先在分号处切，
  // 还超过的块再在逗号、冒号处切（成对括号里面的不切）；不超过的句子保持完整。
  // 括号里面超过这个字数时，也照旧切开
  maxChars: 80,
  // 单元少于这个字数，并进相邻单元（跨句子也算）
  minChars: 8,
  // 长句切开之后，少于这个字数的块不单独成为编号：并入同一个长句里的前一块，
  // 第一块太短时并入后一块。合并之后允许超过 maxChars，宁可长一点，也不留读不懂的半句。
  // 只在同一个长句内部合并，不跨句子。没有这一项（或为 0）时不做这一步。
  minClauseChars: 20,
};

// 分析相关的限制。
export const ANALYZE = {
  maxBatchParagraphs: 30, // 每批段落数上限（标题不计）
  maxTokens: 6000, // 每次请求的输出上限
  maxFailures: 2, // 单个段落失败达到这个次数后不再尝试
  maxBatchLogs: 50, // session 里只保留最近这么多条批次日志
  emptyRetries: 1, // content 为空时的重试次数
  maxTerms: 2000, // 一本书的术语缓存最多这么多条，超出时丢弃最旧的
  maxKnownTerms: 50, // 每批的 user 消息里最多列这么多个已解释过的术语名（一个术语的几种写法各算一个）
  sectionMaxChars: 3000, // 一个小节的正文超过这么多字，就在这之后切开，后面算新的一节（重点句按小节选，见 sections.js）
  maxSectionsPerBatch: 4, // 每次请求（批次或单独的小节重点请求）最多列这么多个已结束的小节，多出的留到下一次
  // 补齐分析的目标：从当前屏往后连续分析好的内容少于这么多屏、或者少于这么多字时，补齐（判断见 src/lib/refill.js）。
  // 字数这一条针对图片多的屏：字少、翻得快，只按屏数算会来不及。
  leadScreens: 2,
  leadChars: 1000,
  contextChars: 800, // 每批后面附的后文最多这么多字，只供模型参考，不分析
};

// 校验时的截断长度（字符数），以及各类条数上限。
export const LIMITS = {
  summary: 80,
  reason: 60,
  keyPoint: 60, // 要点的文字，提示词要求不超过 40 字，这里是宽松的上限
  sectionTops: 2, // 每个小节最多保留几句重点句，和 prompt.js 里 SYSTEM_PROMPT 写的"最多 2 句"一致
  checklistPoints: 8, // 章节清单最多保留几条，和 prompt.js 里 SYSTEM_PROMPT 写的"最多 8 条"一致
};

// 七类标签。name 是界面上的中文名，color 是侧边栏卡片上的色块颜色。
// heading 是插件分段时没认出来的小标题（字号和正文一样），由模型标出；它不是正文，不画遮罩、不划线。
// 侧边栏把它画成标题卡片，不显示色块，这里的颜色只是让每个标签都有 color 字段。
// exercise 是练习题：题干、选项、答案、解析和练习后面的评分说明。它不是论述正文，没有可不可以跳过的问题：
// 不可跳过（不画遮罩）、不划线，也不进要点和章节清单；侧边栏按普通卡片显示，色块是"练习题"。
export const LABELS = {
  core: { name: '核心论点', color: '#f5b400' },
  evidence: { name: '论据', color: '#4285f4' },
  example: { name: '案例', color: '#34a853' },
  filler: { name: '修饰过渡', color: '#9aa0a6' },
  repeat: { name: '重复', color: '#b0a090' },
  heading: { name: '小标题', color: '#5f6368' },
  exercise: { name: '练习题', color: '#26a69a' },
};
export const LABEL_IDS = Object.keys(LABELS);

// 划线句的三种类型，按句子判断，不按段落的 label：同一段里可以同时有观点句和方法句。
// name 是界面上的中文名。划线的颜色和线型取决于设置里的配色方案，定义在 src/content/line-style.js。
// 这里的顺序（claim、method、fact）也是同一个句子被模型标成多类时的优先级。
export const MARK_TYPES = {
  claim: { name: '观点' }, // 作者的主张、判断、结论
  method: { name: '方法' }, // 读者可以照着做的做法、步骤、规则、原则
  fact: { name: '事实' }, // 数据、研究结果、案例里的关键事实
};
export const MARK_TYPE_IDS = ['claim', 'method', 'fact'];

// 正文高亮里遮罩和竖条的样式（content.js 里有一份副本，以那份为准）。
// 只分两档：每段的关键句（结果里的 spans 经过 mark-select.js 按划线比例选出的那些）画下划线；
// 可跳过的段落用页面背景色遮罩变淡并加灰色竖条。
// 关键句下划线的颜色和线型取决于类型（见 MARK_TYPES）、重要度（3 级的重点句换颜色）和配色方案，
// 定义在 src/content/line-style.js，这里没有副本。
export const HIGHLIGHT = {
  veilOpacity: 0.6,
  skipBar: { rgb: '128,128,128', opacity: 0.45 },
  barWidth: 2,
  barOffset: 6,
};

// 阅读速度和剩余时间的阈值，参考副本（pace-core.js 里有一份，以那份为准）。
// 显示的"分钟/页"里的页指一屏，也就是翻一次页看到的内容；统计的页数是阅读器页脚的全书页码。
export const PACE = {
  maxSecPerScreen: 600, // 一屏的有效时长超过它，视为中途离开，这一屏不计
  maxAwaySecPerScreen: 300, // 窗口失去焦点（阅读页仍在屏幕上）的时间，每屏最多算这么多秒：可能在想或记笔记，也可能在干别的
  maxPageStep: 10, // 一次前进的页码超过它，视为跳读，这一屏不计
  windowPages: 60, // 速度按最近这么多页（页脚页码）统计
  maxSamples: 300, // 样本最多保留这么多个
  minSamples: 3, // 样本少于它时不显示速度
  minPages: 10, // 窗口里的页数少于它时不显示剩余时间
};

// 要点页的范围：本屏、本屏 + 上屏、本章。name 是界面上的中文名，存在设置的 pointsScope 里，未知值按默认处理。
export const POINTS_SCOPES = {
  screen: { name: '本屏' },
  screen2: { name: '本屏 + 上屏' },
  chapter: { name: '本章' },
};
export const POINTS_SCOPE_IDS = Object.keys(POINTS_SCOPES);

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MODEL = 'deepseek-flash';
export const MODEL_OPTIONS = ['deepseek-flash', 'deepseek-v4-pro'];

export const DEFAULT_SETTINGS = {
  // 模型服务商，取值见 src/lib/providers.js 的 PROVIDERS。apiKey、baseUrl、model 是当前服务商的值；
  // profiles 记着每个服务商各自的 { apiKey, baseUrl, model }，切换服务商时不丢另一个的 key。
  // providers.js 引用本文件，所以这里只能写字面值，不能反过来 import providers.js。
  provider: 'deepseek',
  profiles: {},
  apiKey: '',
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  // 分类和挑句子要稳定，不需要多样性：同一段文字多次分析应当得到同样的标注。只影响新装或还没保存过设置的情况，
  // 设置里已经保存过 temperature 的不变。
  temperature: 0,
  maxBatchChars: 4000,
  // 新书还没有手动设置时的默认值：关掉的话，新书不自动分析，也不发判断请求。
  // 侧边栏上的"自动分析"复选框现在改的是当前这本书（见 bookStateKey），不再改它，所以界面上没有地方改它，
  // 只有旧版本存下来的设置里可能是 false。
  autoAnalyze: true,
  highlight: true,
  lineScheme: 'red', // 划线配色方案，取值见 src/content/line-style.js 的 SCHEME_IDS
  legend: true, // 是否在阅读页上显示划线图例（只有 highlight 也开着时才显示）
  pointsScope: 'screen2', // 要点页的范围，取值见上面的 POINTS_SCOPES
  markRatio: 0.2, // 划线比例：实际画出的划线字数不超过正文的这个比例，选句见 src/content/mark-select.js
};

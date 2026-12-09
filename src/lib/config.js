// 全局常量。侧边栏、analyzer、测试共用这一份。
// content.js 是 classic script，不能 import 本文件，
// 所以存储 key 前缀、消息类型名、页块 id 正则和高亮颜色在 content.js 里各有一份副本。
// 改动这里的这些值时，必须同步修改 content.js 里对应的常量。

// 存储 key。所有 key 都以 STORAGE_PREFIX 开头。
export const STORAGE_PREFIX = 'dra:v1:';
export const SETTINGS_KEY = STORAGE_PREFIX + 'settings';

export function sessionKey(bookKey, chapterId) {
  return `${STORAGE_PREFIX}session:${bookKey}:${chapterId}`;
}

// result key 的值是 { [段落id]: { start, end, label, skippable, spans } }，只给内容脚本画高亮用。
// spans 是这一段里要划线的句子范围 [[start, end], ...]，start 和 end 是字节 offset。
export function resultKey(bookKey, chapterId) {
  return `${STORAGE_PREFIX}result:${bookKey}:${chapterId}`;
}

// 内容脚本与侧边栏之间的消息类型。
export const MSG = {
  PAGES: 'dra:pages', // 内容脚本 -> 侧边栏：{ type, book, pages }
  POSITION: 'dra:position', // 内容脚本 -> 侧边栏：{ type, book, chapterId, visiblePageIds }
  SNAPSHOT: 'dra:snapshot', // 侧边栏 -> 内容脚本，返回 { book, pages, position }
  EXPORT: 'dra:export', // 侧边栏 -> 内容脚本，触发样本下载
  PING: 'dra:ping', // 侧边栏 -> 内容脚本，返回 { ok: true }
};

// 页块 id 的格式：<章节id>-<起始偏移>-<页底像素>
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
export const SENTENCE = {
  maxChars: 40, // 句子超过这个字数，就在逗号、冒号处再切成分句
  minChars: 8, // 单元少于这个字数，并进相邻单元
};

// 分析相关的限制。
export const ANALYZE = {
  maxBatchParagraphs: 30, // 每批段落数上限（标题不计）
  maxTokens: 6000, // 每次请求的输出上限
  maxFailures: 2, // 单个段落失败达到这个次数后不再尝试
  maxBatchLogs: 50, // session 里只保留最近这么多条批次日志
  emptyRetries: 1, // content 为空时的重试次数
};

// 校验时的截断长度（字符数）。
export const LIMITS = {
  summary: 80,
  reason: 60,
};

// 五类标签。name 是界面上的中文名，color 是侧边栏卡片上的色块颜色。
export const LABELS = {
  core: { name: '核心论点', color: '#f5b400' },
  evidence: { name: '论据', color: '#4285f4' },
  example: { name: '案例', color: '#34a853' },
  filler: { name: '修饰过渡', color: '#9aa0a6' },
  repeat: { name: '重复', color: '#b0a090' },
};
export const LABEL_IDS = Object.keys(LABELS);

// 正文高亮样式的参考定义（content.js 里有一份副本，以那份为准）。
// 只分两档：每段的关键句（结果里的 spans）画下划线；可跳过的段落用页面背景色遮罩变淡并加灰色竖条。
// 段落整体不画线。
export const HIGHLIGHT = {
  keyLine: { rgb: '214,120,0', opacity: 0.85 },
  keyLineWidth: 2,
  keyLineDrop: 0.2,
  veilOpacity: 0.6,
  skipBar: { rgb: '128,128,128', opacity: 0.45 },
  barWidth: 2,
  barOffset: 6,
};

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MODEL = 'deepseek-flash';
export const MODEL_OPTIONS = ['deepseek-flash', 'deepseek-v4-pro'];

export const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  temperature: 0.3,
  maxBatchChars: 4000,
  autoAnalyze: true,
  highlight: true,
};

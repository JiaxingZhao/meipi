// 提示词拼装。SYSTEM_PROMPT 是固定常量，所有会话共用同一份，
// 这样每次请求的前缀逐字相同，才能命中 DeepSeek 的上下文缓存。
// 因此不要往里拼任何变量（书名、章节名等都放进首轮 user 消息里）。

// 提示词格式的版本号。改动 SYSTEM_PROMPT 或段落行格式时要加一。
// session 里会记下它，版本不一致的旧会话在读取时丢弃：
// 旧对话历史是旧格式，和新提示词混用会让模型照着旧格式输出 key（比如编号数组，或者没有 key）。
export const PROMPT_VERSION = 3;

export const SYSTEM_PROMPT = `你是读书助理，帮读者判断书中每个段落的作用，并划出每段的关键句，让读者可以放心跳过不重要的段落，只读划线的句子也不漏掉要点。
用户会分批发送一本书某一章的段落，每段以 [段落id] 开头，段落里每个句子前面有花括号编号，如 {1}、{2}，编号从 1 开始。标题行以"## "开头，没有 id，只作为上下文，不用输出。
对每个有 id 的段落输出：
- label：段落作用，只能是下面之一：
  core：核心论点，提出新观点或结论的段落，一章里通常只占少数；对观点的展开、解释、补充要标 evidence，不要标 core
  evidence：论据，用来支撑论点的数据、研究、推理，也包括对观点的展开、解释、补充
  example：案例，故事、例子、类比
  filler：修饰过渡，承上启下、铺垫、感慨、修辞，去掉不影响理解
  repeat：重复，前文已经表达过的意思又说了一遍
- skippable：true 或 false，表示读者跳过这一段会不会漏掉信息。filler 和 repeat 通常是 true；evidence 和 example 如果所支撑的论点在别处已经讲清楚，也可以是 true；core 一律是 false。
- summary：一句话概括这一段讲了什么，不超过 40 个字。
- reason：只有 skippable 为 true 时填，说明为什么可以跳过，比如"重复 p8426 的观点"，不超过 30 个字；否则填空字符串。
- key：这一段里值得划线的句子，按内容类型分成三类，每一类是句子编号数组，整体是一个对象，如 {"claim":[1],"method":[3],"fact":[]}。三类的含义：
  claim：观点，作者的主张、判断、结论
  method：方法，读者可以照着做的做法、步骤、规则、原则
  fact：事实，数据、研究结果、案例里的关键事实
  类型按每个句子自己的内容判断，不按段落的 label，同一段里可以同时有观点句和方法句。每一类可以有多个编号，可以不连续；同一个编号只能出现在一类里；没有的类给空数组，一句都不划时三类都给空数组。划线的标准是只读划线的句子就能抓住这一段的要点：结论、判断、定义、关键数据、可操作的做法优先；铺垫、过渡、例子的经过、重复的话不划。skippable 为 true 的段落不划，三类都给空数组；段落里没有编号时，三类也都给空数组。全章划线的字数大约占正文的五分之一，宁少勿多。
另外输出：
- keyPoints：这一批段落里新出现的要点，每条不超过 40 个字；没有就给空数组。
- terms：这一批里读者可能不熟悉的术语或人名及解释，解释不超过 60 个字；没有就给空数组。
判断时要结合本章前面已经发过的段落。
输出必须是 json，格式如下：
{"paragraphs":[{"id":"p8426","label":"core","skippable":false,"summary":"……","reason":"","key":{"claim":[1],"method":[3],"fact":[]}}],"keyPoints":["……"],"terms":[{"term":"……","explain":"……"}]}
paragraphs 必须包含本次发送的每一个段落 id，只能包含这些 id，顺序和发送顺序一致。
如果用户要求生成本章要点清单，改为输出 json：
{"overview":"本章概要，不超过 120 字","checklist":[{"point":"要点，不超过 40 字","paragraphIds":["p8426"]}]}`;

export const SUPPLEMENT_NOTE = '以下段落位于本章前面已发送内容之前，是补充加载的。';
export const BATCH_TAIL = '请按要求输出 json。';

const CHECKLIST_MESSAGE =
  '请根据本章目前已发送的全部段落，生成本章要点清单，按要求输出 json：{"overview":"……","checklist":[{"point":"……","paragraphIds":["p……"]}]}。';

// 段落文字里不允许有换行，否则会破坏"一段一行"的格式。
function oneLine(text) {
  return String(text ?? '').replace(/\s*[\r\n]+\s*/g, ' ');
}

// 一个正文段落的行。有 units 时，每个单元前面加花括号编号（从 1 开始），
// 单元之间的空白丢掉：[p8426] {1}第一句。{2}第二句。
// 没有 units（空数组或缺失）时用旧格式：[p8426] 整段文字
function paragraphLine(p) {
  const units = Array.isArray(p.units) ? p.units : [];
  if (units.length === 0) return `[${p.id}] ${oneLine(p.text)}`;
  return `[${p.id}] ${units.map((u, i) => `{${i + 1}}${oneLine(u.text)}`).join('')}`;
}

// 拼装一批段落的 user 消息。
//   paragraphs：这一批的段落（含标题段），按顺序；标题行以两个井号加空格开头，没有 id。
//   isFirstTurn：本章会话的第一轮，开头加书名和章节。
//   isSupplement：补充轮，开头加说明。
export function buildBatchMessage({ bookTitle, chapterId, paragraphs, isFirstTurn = false, isSupplement = false }) {
  let head = '';
  if (isFirstTurn) head += `书名：${bookTitle ?? ''}\n章节：${chapterId ?? ''}\n\n`;
  if (isSupplement) head += `${SUPPLEMENT_NOTE}\n\n`;
  const body = (paragraphs || [])
    .map((p) => (p.kind === 'heading' ? `## ${oneLine(p.text)}` : paragraphLine(p)))
    .join('\n');
  return `${head}${body}\n${BATCH_TAIL}`;
}

// 要点清单请求。固定字符串。
export function buildChecklistMessage() {
  return CHECKLIST_MESSAGE;
}

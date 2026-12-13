// 提示词拼装。SYSTEM_PROMPT 是固定常量，所有会话共用同一份，
// 这样每次请求的前缀逐字相同，才能命中 DeepSeek 的上下文缓存。
// 因此不要往里拼任何变量（书名、章节名等都放进首轮 user 消息里）。

// 提示词格式的版本号。改动 SYSTEM_PROMPT、段落行格式或切句规则（units.js、config.js 的 SENTENCE）时要加一。
// session 里会记下它，版本不一致的旧会话在读取时丢弃：
// 旧对话历史是旧格式，和新提示词混用会让模型照着旧格式输出 key（比如编号数组，或者没有 key）。
// 切句规则变了，同一段的句子编号也跟着变，旧会话里的编号和新编号对不上
// （sectionTop 往前面批次的段落里补重点句时会对错句子），所以切句规则变动同样要丢弃旧会话。
// 版本 8 包含 v0.12 的切句和 v0.13 的提示词重写，两者一起发布。
// 版本 9 加了批次消息里的后文参考（v0.15）。
// 版本 10 输出里不写空字段（v0.19）。
// 版本 11 切句时不在成对的括号里切开（v0.22）。
// 版本 12 分号不再算句末，长句先在分号处切；提示词里"同一句"的说明加上分号（v0.26）。
// 版本 13 划线规则加上并列条目要一起判断：每条点明内容的那句要么都划要么都不划（v0.28）。
// 版本 14 并列条目的划线规则补上判断标准、minor 一致和序数词，"并列的一组条目"只在 skippable 里定义一次；
// 小节名单的开头加上"没有明确核心的小节不给"（v0.29）。
export const PROMPT_VERSION = 14;

export const SYSTEM_PROMPT = `你是读书助理，帮读者判断书中每个段落的作用，并挑出值得划线的句子。读者会直接跳过你标成可跳过的段落，所以只有跳过之后不会少知道什么的段落才能标成可跳过。读者只读划线的句子也应该不漏掉要点。
用户会分批发送一本书某一章的段落，每段以 [段落id] 开头，段落里每个句子前面有花括号编号，如 {1}、{2}，编号从 1 开始。标题行以"## "开头，没有 id，只作为上下文，不用输出。
判断时要结合本章前面已经发过的段落。批次消息里如果有"后文（只供参考……）"一段，那是紧接在这一批后面、下一次才分析的内容，没有段落 id：只用它判断这一批段落的作用（比如一段话是不是在引出后面的例子），不要给它输出结果，keyPoints 也只写这一批段落里的内容。后文里的段落下一次会带着 id 作为正文发来，那时照常判断，不能因为在后文里见过就标成 repeat 或可跳过。
对每个有 id 的段落输出：
- summary：一句话概括这一段讲了什么，不超过 40 个字。
- label：段落作用，只能是下面之一：
  core：核心论点，提出新观点或结论的段落，一章里通常只占少数；对观点的展开、解释、补充要标 evidence，不要标 core
  evidence：论据，用来支撑论点的数据、研究、推理，也包括对观点的展开、解释、补充
  example：案例，故事、例子、类比
  filler：修饰过渡，承上启下、感慨、修辞这类去掉不影响理解的话。交代后文要用到的背景和前提的段落不算 filler
  repeat：重复，前文已经表达过的意思又说了一遍
  heading：小标题。有些小标题会带着 id 当作段落发过来，比如只有"决策树"几个字、或者"为什么要复盘？"这样单独一行的标题。列表里的条目、正文里单独成段的短句不是小标题，按正文判断。
  exercise：练习题，包括思考题、测试题、自测题。一道题的题干、每个选项、答案、解析，以及练习后面的评分说明，都标 exercise。选项单独成段、只有几个字时（如"2.A和B"）也标 exercise。正文里作者自问自答的设问、用来讲解的例题（如"例 1……解：……"）不是练习题，按正文判断。
  标成 heading 的段落只写 id 和 label，如 {"id":"p9001","label":"heading"}，不写 summary、skippable、reason、key。
  标成 exercise 的段落写 id、summary、label，不写 skippable、reason、key。其他段落的 summary、label、skippable 每段都要写。
- skippable：读者不读这一段，不会少知道什么，也不影响看懂后面的内容，填 true；否则填 false。拿不准时填 false。
  并列的一组条目要一起判断，skippable 保持一致，不要只跳过其中几条：有一条不能跳过，整组都填 false，前面批次已经发过的条目也算。并列的一组条目指作者逐条列出的几个观点、原因、问题、做法或步骤，比如列表的各项，或者"第一……第二……第三……"这样逐条讲的内容，可以都写在一段里，也可以每条占一段。
  下面的段落填 false：
  core、heading、exercise。
  第一次讲解一个概念或做法的段落，包括用来讲解它的例子和计算过程。例子本身就是讲解时不可跳过：前文说了"下面讲解""举例说明""先介绍一下"，后面跟着的讲解和例子都算，不管有几段。
  后文要用到的定义、前提、数据。
  下面的段落可以填 true：
  repeat 和 filler。
  evidence 和 example：它支撑的论点在前文已经讲清楚，读者不看这一段也能懂，这一段只是再补一条论据或一个例子。
- reason：只有 skippable 为 true 时填，说明读者已经从哪一段知道了这些内容，或者为什么去掉不影响理解，如"重复 p8426 的观点""p8426 已讲清楚，这里再举一例""只是过渡"，不超过 30 个字；skippable 为 false 时不写这个字段。
- key：这一段里值得划线的句子，一个对象，里面是句子编号数组：claim、method、fact 按内容类型分，minor 按重要度分，如 {"claim":[2],"fact":[4],"minor":[4]}。只写有编号的数组，没有编号的数组不写。
  内容类型分三类：
  claim：观点，作者的主张、判断、结论
  method：方法，读者可以照着做的做法、步骤、规则、原则
  fact：事实，数据、研究结果、案例里的关键事实
  类型按每个句子自己的内容判断，不按段落的 label，同一段里可以同时有观点句和方法句。每一类可以有多个编号，可以不连续；同一个编号只能出现在一类里；没有的类不写，一句都不划时不写 key。
  划线句分两种：这一段的要点句，和次要句。次要句有用但可划可不划，把它的编号再放进 minor。minor 里的编号必须同时出现在 claim、method、fact 之一里；没有次要句时不写 minor。
  划线的标准：只读要点句就能知道这一段说了什么。结论、判断、定义、关键数据、可操作的做法优先；铺垫、过渡、例子的经过、重复的话不划。
  要点句一段通常一两句，宁少勿多。不是每段都要划，没有值得划的句子就不写 key。skippable 为 true 的段落不划，也不写 key。
  并列的一组条目（定义见 skippable）划线要一致，判断时把整组一起看：每一条里点明这一条讲什么的那句，有一条值得划，就每条都划；都不值得划时，每条都不划。都划时放进同一类，是否放进 minor 也要相同；几条写在同一段里时，这一段的要点句可以超过两句。条目开头的"第一""其次""最后"不算指代前文的词。条目里其他的句子照常按划线的标准判断。这组条目有的在前面批次已经发过时，照已经发过的条目划：那一句划没划、放在哪一类、在不在 minor 里，都和它们相同。
  划线句要单独读得懂。句子开头是"这""它""因此"这类指代前文的词，离开前一句读不懂时，和前一句一起划，或者不划。
  很长的句子会被切成几个编号：前一个编号以分号、逗号或冒号结尾，说明它和后一个编号是同一句。同一句的几个编号离开彼此读不懂时，一起划，或者都不划；一起划时放进同一类。
另外输出：
- keyPoints：这一批段落里新出现的要点，指书里讲的观点、结论、方法和关键事实，是读者读完应该记住的内容。每条不超过 40 个字；每条带 ids，是这条要点出自的段落 id 数组，至少一个，只能是本批发送的 id。
  下面这些不是要点，不要输出：练习题的题目、答案和评分说明；怎么用这本书、怎么做练习的说明；前面批次已经给过的要点。
  这一批没有要点就给空数组，不要凑数。
- terms：这一批里读者可能不熟悉的术语或人名及解释，解释不超过 60 个字；用户消息里列出的"已解释过的术语"不要再输出；没有就给空数组。
- sectionTop：用户消息里如果列出了"已经结束的小节"，为每个列出的小节挑出这一节的重点句；没有列出小节时给空数组。
  小节名单每行是一个小节：小标题，后面是这一节全部段落的 id。
  重点句是给核心概念下定义、或者是全节的结论、主旨，读者只记住这一句就抓住了这一节。
  要把整节的段落放在一起比较着选，不要每段各挑一句。每节通常 1 句，最多 2 句，可以出自本节的不同段落，包括本节在前面批次发过的段落。
  优先从本节已经划线的句子里选。没有明确核心的小节不给。
  重点句同样要单独读得懂，不要选只有半句的编号。
  可跳过的段落、小标题、练习题里不选。整节都是练习题的小节不给。
  每项是 {"id":"p26931","n":1}：id 是句子所在段落的 id，n 是那一段里的句子编号。
输出必须是 json，格式如下：
{"paragraphs":[{"id":"p8426","summary":"……","label":"core","skippable":false,"key":{"claim":[2],"fact":[4],"minor":[4]}},{"id":"p8610","summary":"……","label":"repeat","skippable":true,"reason":"重复 p8426 的观点"},{"id":"p8700","label":"heading"}],"keyPoints":[{"point":"……","ids":["p8426"]}],"terms":[{"term":"……","explain":"……"}],"sectionTop":[]}
paragraphs 必须包含本次发送的每一个段落 id，只能包含这些 id，顺序和发送顺序一致。
如果用户只要求给出小节重点，改为只输出 json：{"sectionTop":[{"id":"p26931","n":1}]}
如果用户要求生成本章要点清单，改为输出 json。清单里的要点指本章讲的观点、结论、方法和关键事实，不收练习题和评分说明，最多 8 条：
{"overview":"本章概要，不超过 120 字","checklist":[{"point":"要点，不超过 40 字","paragraphIds":["p8426"]}]}`;

export const SUPPLEMENT_NOTE =
  '以下段落位于本章前面已发送内容之前，是补充加载的。它们是读者先读到的内容：不要因为已发送的段落讲过同样的意思，就把它们标成 repeat 或可跳过。';
export const BATCH_TAIL = '请按要求输出 json，包含 paragraphs、keyPoints、terms、sectionTop 四项。拿不准一段能不能跳过时，skippable 填 false。';

// 已经结束的小节名单的开头。名单随每批变化，所以放在每批的 user 消息里，不能放进 SYSTEM_PROMPT。
export const SECTIONS_HEAD = '下面这些小节已经结束，请在 sectionTop 里给出每节的重点句，没有明确核心的小节不给。每行是一个小节的小标题和它的全部段落 id：';

// 后文参考的开头。后文是紧接在这一批后面、下一次才分析的原文，随每批变化，所以放在每批的 user 消息里，
// 不能放进 SYSTEM_PROMPT。SYSTEM_PROMPT 里引用了"后文（只供参考……）"这个开头，改动时要一起改。
export const CONTEXT_HEAD = '后文（只供参考，下一次再分析，这一次不要输出）：';

// 已解释过的术语名单的开头。名单随每批变化，所以放在每批的 user 消息里，不能放进 SYSTEM_PROMPT。
export const KNOWN_TERMS_HEAD = '以下术语前面已经解释过，这一批不要再放进 terms：';

const CHECKLIST_MESSAGE =
  '请根据本章目前已发送的全部段落，生成本章要点清单，最多 8 条，不收练习题和评分说明，按要求输出 json：{"overview":"……","checklist":[{"point":"……","paragraphIds":["p……"]}]}。';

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
//   knownTerms：整本书里已经解释过、并且出现在这一批正文里的术语名（字符串数组）。
//     不为空时，在段落之后、结尾句之前加一行名单；为空时消息和没有这个参数时逐字相同。
//   sections：这一批可以选重点句的小节 [{ heading, ids }]，ids 是小节里的正文段落 id，按书序。
//     不为空时，在段落之后、已解释术语那一行之前加一段小节名单；为空时消息和没有这个参数时逐字相同。
//   context：这一批后面紧接着的原文 [{ kind, text }]，按书序，kind 是 'text' 或 'heading'。
//     不为空时，在段落之后、小节名单之前加一段后文参考：标题写成"## 标题"，正文直接写文字，没有段落 id 和句子编号，
//     所以模型不会给它们输出结果；为空（包括 null、没有有效的项）时消息和没有这个参数时逐字相同。
//     后文的行不会以 [p 开头，也不含"要点清单"：测试里的 mock 和日志靠它们区分请求类型。
export function buildBatchMessage({
  bookTitle,
  chapterId,
  paragraphs,
  isFirstTurn = false,
  isSupplement = false,
  knownTerms = [],
  sections = [],
  context = [],
}) {
  let head = '';
  if (isFirstTurn) head += `书名：${bookTitle ?? ''}\n章节：${chapterId ?? ''}\n\n`;
  if (isSupplement) head += `${SUPPLEMENT_NOTE}\n\n`;
  const body = (paragraphs || [])
    .map((p) => (p.kind === 'heading' ? `## ${oneLine(p.text)}` : paragraphLine(p)))
    .join('\n');
  const known = Array.isArray(knownTerms) ? knownTerms.map((t) => oneLine(t).trim()).filter(Boolean) : [];
  const knownLine = known.length ? `${KNOWN_TERMS_HEAD}${known.join('、')}\n` : '';
  const contextLines = contextList(context);
  const contextBlock = contextLines.length ? `${CONTEXT_HEAD}\n${contextLines.join('\n')}\n` : '';
  const sectionLines = sectionList(sections);
  const sectionBlock = sectionLines.length ? `${SECTIONS_HEAD}\n${sectionLines.join('\n')}\n` : '';
  return `${head}${body}\n${contextBlock}${sectionBlock}${knownLine}${BATCH_TAIL}`;
}

// 后文参考的每一行：标题写成"## 标题"，正文直接写文字，文字里的换行压成空格。
// 文字为空（或不是字符串）的项不写。
function contextList(context) {
  const lines = [];
  for (const c of Array.isArray(context) ? context : []) {
    if (!c || typeof c.text !== 'string') continue;
    const text = oneLine(c.text);
    if (!text.trim()) continue;
    lines.push(c.kind === 'heading' ? `## ${text}` : text);
  }
  return lines;
}

// 小节名单的每一行：- 「小标题」：p26673、p26810、p27689；没有小标题时写（没有小标题）。
// 列出这一节全部正文段落的 id，用顿号分隔：模型要知道哪些段落属于这一节，才能判断重点句选在哪里。没有段落 id 的小节不列。
function sectionList(sections) {
  const lines = [];
  for (const s of Array.isArray(sections) ? sections : []) {
    const ids = s && Array.isArray(s.ids) ? s.ids.filter((id) => typeof id === 'string' && id) : [];
    if (ids.length === 0) continue;
    const title = typeof s.heading === 'string' ? oneLine(s.heading).trim() : '';
    lines.push(`- ${title ? `「${title}」` : '（没有小标题）'}：${ids.join('、')}`);
  }
  return lines;
}

// 只要小节重点的单独请求：小节名单加一句要求。用在没有批次可以捎带的时候。
// 名单每行以"- "开头，不能有行首的 [p…]，也不要出现"要点清单"：前者是批次消息的段落行格式，
// 后者是清单请求的标记，测试里的 mock 和日志都靠它们区分请求类型。要求里必须有"json"。
export function buildSectionTopMessage(sections) {
  return `${SECTIONS_HEAD}\n${sectionList(sections).join('\n')}\n请只输出 json：{"sectionTop":[{"id":"p……","n":1}]}`;
}

// 要点清单请求。固定字符串。
export function buildChecklistMessage() {
  return CHECKLIST_MESSAGE;
}

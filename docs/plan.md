# 得到读书助手 v0.1 实现方案

（2026-12-12 起插件改名为"眉批"。本文是各版本的方案记录，正文里的旧名字保留原样。）

## 1. 目标

这是一个 Chrome MV3 插件，用在得到网页版电子书阅读器上。插件给每个段落标出它的作用，并给每个段落写一句概括。可以跳过的段落额外说明为什么可以跳。每章最后生成一份要点清单。读者靠这些放心跳过修饰、重复的内容，又不会漏掉信息。

v0.1 要求在浏览器里能跑通完整流程：读页面、分段、调用 DeepSeek、侧边栏展示、正文高亮。分段规则目前是在没有真实样本的情况下写的，所以必须带调试视图和"导出样本"功能，后续用真实数据校准。

## 2. 已核实的事实（不要按记忆改动）

### 2.1 阅读器 DOM（用户在 DevTools 里看到的）

- 阅读页在 `https://www.dedao.cn/` 下，具体路径和书 ID 参数还没确认。
- 正文用 SVG 渲染。结构如下：

```
div.reader-book-wrapper
  div.reader-book-svg
    div.svg-wrapper            style="left: -606px;"  翻页时 left 变化，一屏两页，每页宽 303
      div#cover.xhtml.book-chapter-wrapper          其他章节的容器是空的
      div#Section13.xhtml.book-chapter-wrapper      当前章
        div#Section13.xhtml-8426-9023               一个页块
        div#Section13.xhtml-9517-10312
        ...
        div#Section13.xhtml-17164-19335  style="width: 303px; position: relative;"
          div
            <!--?xml ...-->
            svg  width="303" height="1289"
              style
              image  x y width height offset="17164" href="https://....jpg"
              text   x="40.000000" y="220.000000" width="20.000000" top="203.000000" height="22.000000"
                     style="font-size:20px;fill:rgb(0, 0, 0);font-family:'FZFangSong-Z02';"
                     offset="17240" len="3">▲</text>
              text ... offset="17243" len="3">图</text>
              text ... offset="17246" len="1">5</text>
```

- 每个字是一个 `<text>`，文字内容就是这个字。
- `offset`/`len`：中文是 3，ASCII 是 1，所以 offset 应该是该字在章节源文件里的 UTF-8 字节位置。两个相邻字之间 offset 不连续，说明中间有 HTML 标签。
- 页块 id 的格式是 `<章节id>-<起始偏移>-<页底像素>`，正则写成 `^(.+?\.x?html)-(\d+)-(\d+)$`。页底像素是页高（svg height，1289）的整数倍，所以 `页序号 = round(页底像素 / 页高) - 1`，第一页的序号是 0。（v0.25 更正：最后那个数是页顶像素，章节第一页是 0，页序号应为 `round(页顶像素 / 页高)`，见第 32 节。）
- DOM 里只保留当前章附近的约 9 页，翻页时会增删页块，是一个滑动窗口。页面接口一次返回 4 页，返回内容是加密的。插件只读 DOM，不调用这个接口，也不解密。
- 章节容器带 `user-select: none`，但这不影响内容脚本读取。
- 用户装了 Relingo 插件，它会改这些页块，比如加 `data-relingo-block="true"`。插件必须忽略 Relingo 造成的 DOM 变动。

### 2.2 DeepSeek API（2026-12-09 查过官方文档）

v0.17 起模型服务商可选，DeepSeek 仍是默认，请求不变；智谱 GLM 见第 24 节，v0.18 加的通义千问见第 25 节。

- 接口：`POST https://api.deepseek.com/chat/completions`，格式和 OpenAI 兼容。请求头 `Authorization: Bearer <key>`。
- 模型名：默认 `deepseek-flash`（DeepSeek-V4.1-Flash），也可以选 `deepseek-v4-pro`。不要写成 `deepseek-chat`。
- 思考模式默认是开着的，所以请求体里必须显式传 `"thinking": {"type": "disabled"}`。关掉思考后 temperature 才生效，速度也更快。
- JSON 输出：传 `"response_format": {"type": "json_object"}`，同时提示词里要出现 "json" 这个词，并给出输出示例。
- JSON 失败时返回的 content 可能全是空格，而 `finish_reason` 仍然是 `stop`。代码要处理这种情况，重试。
- `finish_reason` 等于 `"length"` 表示输出被截断了。
- 非思考模式下 `max_tokens` 默认是 8K，要显式设置。
- usage 里有 `prompt_tokens`、`completion_tokens`、`prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`。
- 缓存规则：每次请求会在"用户输入末尾"和"模型输出末尾"各建一个缓存单元。后续请求必须完整匹配某个单元才算命中。所以一章内的请求组织成多轮对话，后一次请求的 messages 是前一次 messages 加上新内容，前面部分逐字不变。
- 价格（每百万 token，美元，非高峰时段）：缓存未命中输入 0.15，命中 0.003，输出 0.6。高峰时段翻倍。

## 3. 架构

不引入任何依赖，没有构建步骤。用户在 `chrome://extensions` 里"加载已解压的扩展程序"直接选项目根目录就能用。

```
manifest.json
package.json              "type": "module"，scripts.test = "node --test test/"
README.md                 加载和使用步骤
src/background.js         只负责：点击插件图标时打开侧边栏
src/content/content.js    classic script（不是 module）：读 DOM、上报数据、画高亮、导出样本
src/content/content.css   高亮样式
src/lib/config.js         常量：分段阈值、分批上限、标签定义、默认设置、storage key
src/lib/segment.js        纯函数：页块数据 -> 段落
src/lib/prompt.js         system prompt 和每轮 user 消息的拼装
src/lib/validate.js       解析和校验模型返回的 JSON
src/lib/deepseek.js       调用 API，处理重试、超时、错误
src/lib/analyzer.js       每章一个会话：分批、排队、调用、写结果
src/sidepanel/sidepanel.html / .css / .js    界面，同时负责调度
test/*.test.js            node --test
```

数据流：

1. 内容脚本发现新页块后，提取字符数据，通过 `chrome.runtime.sendMessage` 发给侧边栏。侧边栏没开时这个调用会报 "Receiving end does not exist"，要 catch 并忽略。
2. 侧边栏打开时，对当前标签页发 `chrome.tabs.sendMessage({type:'dra:snapshot'})`，拿到 DOM 里现有的所有页。
3. 侧边栏在内存里按章节保存页数据，分段，然后交给 analyzer 调 DeepSeek。结果写进 `chrome.storage.local`。
4. 内容脚本监听 `chrome.storage.onChanged`，读结果并在正文上画高亮。侧边栏和内容脚本之间只通过 storage 传高亮结果，不需要互相发消息。

LLM 调用放在侧边栏页面里，不放 service worker。原因是 MV3 的 service worker 在长时间等待 fetch 时会被回收，而一批输出可能要几十秒。这样设计的结果是只有侧边栏打开时才会分析，界面上要写明这一点。这同时也起到控制花费的作用。

## 4. 模块规格

### 4.1 manifest.json

- `manifest_version: 3`，名称"得到读书助手"，版本 `0.1.0`。
- permissions：`sidePanel`、`storage`、`unlimitedStorage`。
- host_permissions：`https://*.dedao.cn/*`、`https://api.deepseek.com/*`。
- background：`{"service_worker": "src/background.js", "type": "module"}`。
- side_panel：`{"default_path": "src/sidepanel/sidepanel.html"}`。
- action：只设 default_title。
- content_scripts：matches `https://*.dedao.cn/*`，js `src/content/content.js`，css `src/content/content.css`，run_at `document_idle`。

### 4.2 background.js

在 `onInstalled` 和 `onStartup` 时调用 `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`。不做其他事。

### 4.3 content.js（classic script，整个文件包在 IIFE 里）

数据格式：

```
Glyph = { o, l, c, x, y, w, t, h, fs }   offset、len、字符、x、y、width、top、height、字号
Image = { o, x, y, w, h }
Page  = { pageId, chapterId, beginOffset, pxBottom, pageHeight, pageIndex, glyphs: Glyph[], images: Image[] }   // v0.25 起 pxBottom 改名 pxTop，见第 32 节
Book  = { key, title, url }
```

- `t` 取 `top` 属性。没有 top 属性时用 `y - h * 0.85`。`fs` 从 style 里的 `font-size:(数字)px` 取，取不到用 h。
- `getBook()` 集中处理书的识别：依次取 URL 参数 `id`、`enid`、`bid`、`book_id`，都没有就用 `location.pathname`。title 取 `document.title`。key 的推导方式还没确认，所以要在调试视图里显示出来。
- 扫描：
  - 用一个 MutationObserver 观察 `document.body`，开 childList 和 subtree；另外开 attributes，`attributeFilter: ['style']`，用来感知翻页。
  - 回调做 250ms 防抖，然后执行 `scan()`。`scan()` 是幂等的。
  - `scan()` 查询所有 `div.book-chapter-wrapper > div[id]`，用 id 正则筛出页块。
  - 页块里还没有任何 `text[offset]` 或 `image[offset]` 时，先跳过，不记为已发送，因为它的内容可能还没渲染。
  - 已发送的页块 id 记在一个 Set 里，新的页块提取后批量发出 `{type:'dra:pages', book, pages}`。
  - 只关心新出现的页块 id，所以 Relingo 的改动不会导致重复上报。
- 位置：每次 scan 都计算当前可见的页块。判断标准是 getBoundingClientRect 和视口的交集面积超过页块面积的 30%。可见页集合有变化时，发 `{type:'dra:position', book, chapterId, visiblePageIds}`。
- 响应侧边栏的消息：
  - `dra:snapshot`：返回 `{book, pages: 当前 DOM 里所有页块, position}`。
  - `dra:export`：生成一个 JSON 文件，内容是 `{exportedAt, book, pagesHtml: [每个页块的 outerHTML], pages: [提取后的 Page]}`。用 Blob 加 `<a download>` 触发下载，文件名 `dedao-sample-<章节id>-<时间戳>.json`。
  - `dra:ping`：返回 `{ok:true}`，供侧边栏检测内容脚本是否在。
- 高亮：
  - 读取 storage 里的 `dra:v1:result:<bookKey>:<chapterId>` 和设置里的 `highlight` 开关。
  - 对每个页块的 svg：删掉旧的 `g.dra-layer`，再按结果重画。
  - 画法：找出页块里 offset 落在段落范围 `[start, end)` 内的 `text`，按 y 分行，每行算出矩形（最小 x、最小 top、最大 x+w，高度取 h）。
  - 底色层 `<g class="dra-layer dra-under">` 插为 svg 第一个元素，放在 style 之后，位于文字下面。遮罩层 `<g class="dra-layer dra-over">` 追加为最后一个元素。两层都设 `pointer-events: none`。
  - 已画过的 svg 记在 WeakSet 里，页块重新出现时 svg 是新元素，会自动重画。结果或开关变化时，清空 WeakSet，全部重画。
  - 自己插入的节点都带 `dra-layer` class。scan 检查 WeakSet，所以画高亮引起的 DOM 变动不会造成死循环。
  - 不修改任何 `<text>` 元素。
- 各标签的样式：
  - core：底色 `rgba(255, 214, 0, 0.28)`。
  - evidence：段落左侧 3px 蓝色竖条 `rgba(66, 133, 244, 0.6)`，竖条 x 坐标为段落最小 x 减 6。
  - example：同样位置的绿色竖条 `rgba(52, 168, 83, 0.6)`。
  - filler / repeat，以及任何 skippable 为 true 的段落：遮罩层盖一层 `rgba(255, 255, 255, 0.55)`，文字看起来变淡，左侧加灰色竖条 `rgba(128, 128, 128, 0.6)`。
  - 竖条每页、每段画一条，覆盖该段在这一页上的所有行。

### 4.4 segment.js

```
export function segmentChapter(pages, opts = SEGMENT) -> { paragraphs, diagnostics }
```

输入是同一章的 Page 数组，可能乱序，也可能有重复页。

1. 按 pageId 去重，再按 beginOffset 排序。
2. 每页单独统计：
   - 按 offset 排序后，相邻两字的 y 差不超过 `lineYTolerance`（2）就算同一行。
   - `leftMargin`：各行首字 x 四舍五入后取众数，众数并列时取较小值。
   - `rightEdge`：各行末字 x+w 的最大值。
   - `bodyFontSize`：该页所有字号的众数。
3. 页之间的连续性：下一页的 beginOffset 不超过上一页最后一项的 o+l 加上 `pageContiguityBytes`（400），就算连续。不连续时强制分段，并给前一段标 partialEnd、后一段标 partialStart。
4. 按 offset 顺序遍历所有字和图片：
   - 遇到图片：结束当前段落。图片本身不产生段落，但要记进 diagnostics。
   - 某个字是一行的第一个字时，计算以下信号：
     - `gap`：这个字的 o 大于前一项的 o+l。
     - `indent`：这个字的 x 减去本页 leftMargin，不小于 `indentChars`（1.5）乘以字号。
     - `prevShort`：上一行（可能在上一页）的末端，小于上一行所在页的 rightEdge 减 `shortLineChars`（1.5）乘以字号。
     - `font`：和前一个字的字号差大于 `fontSizeDelta`（0.5）。
   - 分段条件：`font || (gap && (indent || prevShort)) || (indent && prevShort)`。
   - 行中间出现 offset 不连续（比如加粗之类的行内标签）时，不分段。
5. Paragraph 结构：

```
{ id: 'p' + start, chapterId, start, end, text, kind: 'text' | 'heading',
  pageIds: [], signals: [], partialStart, partialEnd }
```

   - end 等于最后一个字的 o+l。text 是各字按 offset 顺序直接拼接。
   - 段落平均字号比章节正文字号大 `fontSizeDelta` 以上的，kind 记为 `heading`。
   - partialStart：已加载范围内的第一段，满足以下任一条件时为 false，否则为 true：所在页 pageIndex 为 0；首字有 indent 信号；是 heading。页面不连续之后的那一段，partialStart 为 true。
   - partialEnd：已加载范围内的最后一段总是 true，页面不连续之前的那一段也是 true。
6. diagnostics 包含：每页的 pageId、beginOffset、行数、leftMargin、rightEdge、bodyFontSize、字数；图片列表；总字数。

阈值全部放在 `config.js` 的 `SEGMENT` 常量里。

### 4.5 prompt.js

- `SYSTEM_PROMPT`：一个固定不变的字符串，任何会话都用同一份，不要往里拼变量。内容如下，可以润色措辞，但要素都要保留：

```
你是读书助理，帮读者判断书中每个段落的作用，让读者可以放心跳过不重要的段落，同时不漏掉信息。
用户会分批发送一本书某一章的段落，每段以 [段落id] 开头。标题行以"## "开头，没有 id，只作为上下文，不用输出。
对每个有 id 的段落输出：
- label：段落作用，只能是下面之一：
  core：核心论点，作者要表达的主要观点或结论
  evidence：论据，用来支撑论点的数据、研究、推理
  example：案例，故事、例子、类比
  filler：修饰过渡，承上启下、铺垫、感慨、修辞，去掉不影响理解
  repeat：重复，前文已经表达过的意思又说了一遍
- skippable：true 或 false，表示读者跳过这一段会不会漏掉信息。filler 和 repeat 通常是 true；evidence 和 example 如果所支撑的论点在别处已经讲清楚，也可以是 true；core 一律是 false。
- summary：一句话概括这一段讲了什么，不超过 40 个字。
- reason：只有 skippable 为 true 时填，说明为什么可以跳过，比如"重复 p8426 的观点"，不超过 30 个字；否则填空字符串。
另外输出：
- keyPoints：这一批段落里新出现的要点，每条不超过 40 个字；没有就给空数组。
- terms：这一批里读者可能不熟悉的术语或人名及解释，解释不超过 60 个字；没有就给空数组。
判断时要结合本章前面已经发过的段落。
输出必须是 json，格式如下：
{"paragraphs":[{"id":"p8426","label":"core","skippable":false,"summary":"……","reason":""}],"keyPoints":["……"],"terms":[{"term":"……","explain":"……"}]}
paragraphs 必须包含本次发送的每一个段落 id，只能包含这些 id，顺序和发送顺序一致。
如果用户要求生成本章要点清单，改为输出 json：
{"overview":"本章概要，不超过 120 字","checklist":[{"point":"要点，不超过 40 字","paragraphIds":["p8426"]}]}
```

- `buildBatchMessage({ bookTitle, chapterId, paragraphs, isFirstTurn, isSupplement })` 返回 user 消息字符串：
  - 首轮开头加 `书名：…\n章节：…\n\n`。
  - 补充轮（段落位置在已分析内容之前，用户往回翻时会出现）开头加说明："以下段落位于本章前面已发送内容之前，是补充加载的。"
  - 正文每段一行：`[p8426] 文字`；标题写成 `## 文字`。
  - 结尾一行：`请按要求输出 json。`
- `buildChecklistMessage()` 返回一个固定字符串：要求根据本章目前已发送的全部段落，输出要点清单 json。

### 4.6 validate.js

- `parseModelJson(content)`：先 trim。空字符串返回 `{ok:false, error:'empty'}`；JSON.parse 失败返回 `{ok:false, error:'invalid_json'}`；成功返回 `{ok:true, value}`。
- `validateBatch(value, expectedIds)`，返回 `{ results: {id: r}, missing: [], extra: [], keyPoints: [], terms: [] }`：
  - label 不在五类里的，这一项算作缺失。
  - skippable 可以从字符串 "true"/"false" 转换；label 是 core 时强制设为 false。
  - summary 和 reason 转成字符串、trim，并分别截断到 80 和 60 个字。
  - 不在 expectedIds 里的 id 放进 extra，然后丢弃。
  - keyPoints 只保留非空字符串；terms 只保留 term 和 explain 都非空的项。
- `validateChecklist(value, knownIds)`：overview 转成字符串。checklist 每项要有非空的 point，paragraphIds 里只保留 knownIds 中存在的 id。

### 4.7 deepseek.js

v0.17 起 chatJson 多一个 `provider` 参数，请求体里思考和 JSON 相关的字段、max_tokens 的余量、temperature 的上限由 `providers.js` 的 `requestOptions` 给出，见第 24 节；选 DeepSeek 时下面写的请求体不变。

```
export async function chatJson({ baseUrl, apiKey, model, messages, maxTokens, temperature, fetchImpl = fetch, timeoutMs = 120000 })
  -> { content, finishReason, usage, ms }
export async function testConnection(settings, fetchImpl) -> { ok, ms, error }
```

- 请求体：`{ model, messages, thinking: {type:'disabled'}, response_format: {type:'json_object'}, max_tokens, temperature, stream: false }`。
- baseUrl 去掉末尾的 `/`，再拼 `/chat/completions`。
- 非 2xx 时抛 `ApiError(status, message)`，message 优先用响应体里的 `error.message`。
- 遇到 429、500、502、503 时最多重试 2 次，间隔 1s 和 3s。等待用基于 setTimeout 的 Promise。401 不重试。
- 超时用 AbortController 实现。
- testConnection 发一个很小的请求，内容是"只回复 json：{\"ok\":true}"，max_tokens 设为 20。

### 4.8 analyzer.js

内部用一个 class 或工厂函数，依赖注入 `client`（chatJson）、`storage`（get/set）、`now`，这样单测里可以全部 mock。

每章一个会话，存储在 `dra:v1:session:<bookKey>:<chapterId>`：

```
{ bookKey, chapterId, bookTitle,
  messages: [],              不含 system；user 和 assistant 交替。assistant 内容存 API 返回的原始字符串，不要 parse 后再序列化，否则前缀变化，缓存失效
  results: { [pid]: { start, end, label, skippable, summary, reason } },
  failures: { [pid]: 次数 },
  keyPoints: [], terms: [], checklist: null,
  usage: { requests, promptHit, promptMiss, completion },
  batches: [ { at, ms, paragraphs, chars, usage, ok, error } ]   只保留最近 50 条
}
```

`analyzePending(chapterId, paragraphs, { includeTrailing })` 的流程：

1. 选出要分析的段落：kind 为 text、还没有结果、失败次数小于 2、partialStart 为 false；如果 includeTrailing 为 false，再排除 partialEnd 为 true 的。
2. 如果某段的 start 小于已有结果里最小的 start，这一批按补充轮处理。
3. 分批：每批不超过 `maxBatchChars`（默认 4000，可在设置里改）和 `maxBatchParagraphs`（30）。标题段不算在内，但要放进它所在批次作为上下文。
4. 每批依次执行：
   - 请求的 messages 是 `[system, ...session.messages, {role:'user', content}]`，max_tokens 设为 6000。
   - content 为空：同样的 messages 重试 1 次，仍然失败就记失败。
   - finishReason 为 `length`：把这批拆成两半，分别重新处理；只剩一段时直接记失败。
   - 校验之后：只要有至少一个有效结果，就把这一轮的 user 消息和 assistant 原始 content 追加进 session.messages，写入结果、keyPoints、terms，累加 usage，记一条 batch 日志。missing 里的段落失败次数加 1，下次再分析。
   - 全部无效：不追加到对话历史，只记失败。
   - 每批结束后立即持久化 session，并写 result key（只含高亮需要的字段 start、end、label、skippable），供内容脚本使用。
5. 同一章同一时间只跑一个分析流程。运行中又被调用时，只设一个 rerun 标记，当前流程结束后再跑一次。

`generateChecklist(chapterId, paragraphs)`：

1. 先执行 `analyzePending(..., { includeTrailing: true })`。
2. 再请求 `[system, ...session.messages, {role:'user', content: buildChecklistMessage()}]`。
3. 校验后写入 session.checklist。这一轮不追加进 session.messages。

`clearChapter(chapterId)`：删除这一章的 session 和 result。

### 4.9 侧边栏

调度：

- 当前标签页：用 `chrome.tabs.query({active:true, lastFocusedWindow:true})` 获取，并监听 `tabs.onActivated`、`tabs.onUpdated`，变化时重新拿 snapshot。
- `runtime.onMessage` 收到消息时，只处理 `sender.tab.id` 等于当前标签页的消息。
- 收到 `dra:pages` 后，把页数据合并进内存。如果开着自动分析、已填 key，就对这一章做 500ms 防抖，然后调 analyzePending。
- 当前章节取最近一次 position 消息里的 chapterId。还没有 position 消息时，取最近一次上报页所属的章节。
- 切换到新章节时，对上一章执行一次 `analyzePending(..., { includeTrailing: true })`，让最后一段也得到分析。
- snapshot 失败时，如果当前标签页是 dedao.cn，提示"请刷新阅读页（插件装好之前打开的页面没有加载插件脚本）"；其他网站提示"请打开得到电子书阅读页"。

界面分四个 tab：段落、要点、调试、设置。顶部固定区域显示：

- 书名、当前章节。
- 状态行，例如：已加载 9 页 · 已分析 42 段 · 待分析 6 段 · 分析中。
- 按钮：立即分析（包含最后一段）、生成本章清单。
- 开关：自动分析、高亮。
- 提示文字："侧边栏打开时才会分析"。
- 没填 key 时提示"请先在设置里填 API key"，并说明分段预览不需要 key。

各 tab 内容：

- 段落：按顺序列出当前章的段落卡片。卡片内容：
  - 标签色块，中文名分别是核心论点、论据、案例、修饰过渡、重复。
  - 可跳过标记。
  - summary。
  - 可跳过的段落用灰色显示 reason。
  - 段首 24 个字，用来对照原文定位。
  - 状态：未分析、分析中、失败。
  - 当前可见页上的段落要加边框突出，位置变化时自动滚动到第一张这样的卡片。
  - 提供"只看当前页"开关。
- 要点：累积的 keyPoints（按批次顺序）、terms、清单。清单生成后显示 overview 和 checklist，每条后面标上关联的段落 id。
- 调试：
  - book 的 key、url、title。
  - 页列表：pageId、beginOffset、pageIndex、字数、leftMargin、rightEdge、bodyFontSize。
  - 分段预览：每段的 start、kind、signals、partialStart 和 partialEnd 标记、前 40 个字。
  - 批次日志：时间、耗时、段数、字数、缓存命中和未命中 token、输出 token、成功或失败及错误信息。
  - 本章累计 usage。
  - 按钮：导出样本（发 `dra:export`）、清除本章缓存。
- 设置：
  - 输入项：API key（password 输入框）、baseUrl（默认 `https://api.deepseek.com`）、模型（文本输入框，用 datalist 提供 `deepseek-flash` 和 `deepseek-v4-pro`）、temperature（默认 0.3）、每批字数上限（默认 4000）。
  - 按钮：保存、测试连接（显示结果和耗时）。
  - 注明：baseUrl 换成别的域名，需要在 manifest 里加对应的 host 权限。

设置存储在 `dra:v1:settings`：`{ apiKey, baseUrl, model, temperature, maxBatchChars, autoAnalyze: true, highlight: true }`。默认值放在 config.js 里。key 只存在 `chrome.storage.local`。

界面用原生 DOM 实现，不引入任何库。样式简洁，宽度适配侧边栏（约 360px）。

## 5. 测试要求

运行 `node --test test/`，至少覆盖以下内容。测试里写辅助函数，用"若干行文字、每行的 x、y、字号、offset 步长"来构造 Page。

- segment：
  - 普通段落按缩进和 offset 不连续分段。
  - 段落跨页时 offset 连续，不能被拆开。
  - 行中间 offset 不连续（行内标签）不分段。
  - 图片打断段落。
  - 字号变大的行识别为 heading。
  - 页面不连续时强制分段，并设置 partial 标记。
  - 乱序、重复页的输入结果不变。
- prompt：system prompt 是常量；首轮和后续轮的格式正确；标题行没有 id。
- validate：空内容、非法 JSON、缺失 id、多余 id、非法 label、core 被强制设为不可跳过、字段截断。
- deepseek：用 mock fetch 验证请求体，包括必须有 thinking disabled 和 json_object；429 会重试；401 不重试；超时。
- analyzer：用 mock client 和 mock storage 验证以下行为：
  - 多轮对话的 messages 只追加不修改，assistant 存原始字符串。
  - content 为空时会重试。
  - length 截断时拆成两半。
  - 缺失的 id 下次会再分析，失败 2 次后不再尝试。
  - 跑完一批后 result key 已写入。
  - 补充轮的判定。
  - 运行中再次调用只会追加一次运行。

## 6. 开发约束（执行者必须遵守）

- 不安装任何 npm 依赖，不加构建步骤。lib、sidepanel、background 用 ES module；content.js 是 classic script。
- 代码注释写纯文本中文，不要使用 markdown 语法（不加粗、不画表格、不用 # 标题）。
- 修改已有文件前先读一遍。
- 禁止在前台执行 sleep 命令等待。
- 临时文件放在会话 scratchpad 目录，用完删除。
- 不要碰 `fixtures/` 目录，不要 push，不要调用真实的 DeepSeek API。
- 每完成一个逻辑单元就提交一次。commit message 格式为 `type(scope): 中文描述`，例如 `feat(segment): 按 offset 和版式信号分段`，末尾加一行 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。message 先写进 scratchpad 里的文件，用 `git commit -F`，提交后删除这个文件。建议按以下单元拆分：
  1. 项目骨架：manifest、package.json、README、background、config。
  2. segment 及其测试。
  3. prompt、validate、deepseek 及其测试。
  4. analyzer 及其测试。
  5. content script 和样式。
  6. 侧边栏。
- 每个 js 文件用 `node --check` 检查语法，最后跑一遍全部测试。
- 在这个环境里无法运行 Chrome。最终报告里只能写"单测通过、浏览器里尚未验证"，不要声称功能可用。

## 7. 交付后用户的验证步骤（写进 README）

1. 打开 `chrome://extensions`，开启开发者模式，点"加载已解压的扩展程序"，选择项目根目录。
2. 刷新得到的阅读页。
3. 点插件图标，打开侧边栏。
4. 不填 key，先看调试 tab 里的分段预览是否合理。点"导出样本"，把下载的文件放进 `fixtures/`。
5. 在设置里填 DeepSeek API key，点"测试连接"。
6. 打开自动分析，往后翻页，观察段落卡片、正文高亮和批次耗时。

## 8. 已知待验证项

- 分段规则还没用真实样本校准，导出样本后再调阈值。
- 书 ID 的取法没确认。
- 阅读器预加载的页数够不够，要用批次耗时和翻页速度来对照判断。
- 正文有没有字体混淆，需要通过导出样本检查。

## 9. v0.2：句子级划线

背景：v0.1 给 core 段落整段画下划线，实测一页几乎全被划满，读者分不出重点。改成以句子为单位划线：一段里可以划多处、可以不连续；全章划线字数目标约占正文五分之一。core 段落不再整段画线。

### 9.1 切句：新文件 src/lib/units.js（纯函数）

`splitUnits(chars, opts = SENTENCE)`

- 输入 `chars`：段落里每个字 `{ c, o, l }`，顺序与 `paragraph.text` 一致。
- 输出 `units`：`[{ start, end, text }]`，按顺序。`start` 是单元里第一个非空白字的 `o`，`end` 是最后一个非空白字的 `o + l`，`text` 是去掉首尾空白后的文字。
- 规则，按顺序执行：
  1. 按句末标点切：`。！？；!?;` 和省略号 `…`（连续的 `…` 当一个整体）。句末标点后面紧跟的收尾符号 `"」』）)】》’”'` 归入前一句。
  2. 字数超过 `opts.maxChars` 的句子，在 `，,：:` 处再切成分句（标点留在前一分句末尾），然后从左往右贪心合并：当前块加上下一个分句不超过 `maxChars` 就合并，否则另起一块。单个分句本身超长时就让它超长。
  3. 字数少于 `opts.minChars` 的单元并进前一个单元；没有前一个时并进后一个。
  4. 只有空白的单元不单独存在，并入相邻单元。
- 字数按字符计（`Array.from`）。空输入返回 `[]`。没有任何句末标点的段落整段是一个句子，照样走第 2 步。

config.js 新增 `SENTENCE = { maxChars: 40, minChars: 8 }`。

### 9.2 segment.js

- 正文段落（kind 为 text）多一个字段 `units`，由 `splitUnits` 对该段的字计算；标题段落 `units` 为 `[]`。
- 段落草稿里要临时记下每个字的 `{ c, o, l }` 供切句用，最终输出不带这个数组，只带 `units`。

### 9.3 prompt.js

- 段落行格式改为每个单元前加花括号编号（从 1 开始）：`[p8426] {1}第一句。{2}第二句……`。单元之间的空白丢掉。`units` 为空的正文段落按旧格式 `[id] 文字` 输出。标题行不变。
- 新增导出 `PROMPT_VERSION = 2`。
- SYSTEM_PROMPT 修改（仍是不含任何变量的固定常量）：
  - 说明格式：每个段落里的句子前面有花括号编号，如 {1}、{2}。
  - 收紧 core：core 是提出新观点或结论的段落，一章里通常只占少数；对观点的展开、解释、补充标 evidence。
  - 新字段 key：这一段里值得划线的句子编号数组，如 [1,3]，可以多个、可以不连续，没有就给空数组。划线标准是只读划线部分就能抓住这一段的要点；结论、判断、定义、关键数据、可操作的做法优先；铺垫、过渡、例子的经过、重复的话不划；skippable 为 true 的段落不划。全章划线的字数大约占正文的五分之一，宁少勿多。
  - 示例 json 的段落项里加上 `"key":[1,3]`。

### 9.4 validate.js

`validateBatch(value, expectedIds, unitCounts)`，`unitCounts` 是 `{ id: 该段单元数 }`。

- 每个结果多一个 `key`：整数数组。接受数字和数字字符串；只保留 1 到单元数之间的整数；去重；升序。
- `key` 缺失或不合法时给 `[]`，不算这一段缺失。
- `skippable` 为 true 时 `key` 强制为 `[]`。
- `unitCounts` 里没有这个 id 时 `key` 为 `[]`。

### 9.5 analyzer.js

- session 新增字段 `promptVersion`，新建时等于 `PROMPT_VERSION`。从存储读出的 session 如果 `promptVersion` 不等于当前版本，丢弃它，按空 session 处理（旧对话历史的格式和新提示词不一致，混用会让模型照着旧格式不输出 key）。下次 persist 会覆盖存储里的旧数据。
- processBatch 把各段 `units.length` 作为 `unitCounts` 传给 validateBatch。
- 每段结果存：`{ start, end, label, skippable, summary, reason, key, spans, chars, keyChars }`。
  - `spans`：`key` 里每个编号对应单元的 `[start, end]`（字节 offset）。
  - `chars`：段落正文字数。
  - `keyChars`：划线单元的字数合计。
- compactResults 输出 `{ start, end, label, skippable, spans }`。

### 9.6 content.js

- 可跳过段落：照旧遮罩变淡并画灰色竖条，不画下划线。
- 其他段落：对 `spans` 里每个 `[s, e]`，取 offset 在 `s <= o < e` 的字，按行分组，每行画一条下划线（沿用现在 core 下划线的画法和样式）。
- 不再给 core 段落整段画线。没有 `spans` 字段的旧结果不画线。
- `HIGHLIGHT.coreLine*` 改名为 `keyLine*`，config.js 里的参考副本同步修改。

### 9.7 侧边栏

- 段落卡片：已分析且 `key` 非空时，在概括下面显示划线句原文，多句之间用"……"连接，样式区别于概括（颜色偏深橙，字号与 snippet 相同）。
- 调试 tab：在"本章累计 usage"下面加一行统计：已分析段落数、各类段落数、可跳过段落数、划线占比（`keyChars` 合计 / `chars` 合计，只统计带 `chars` 字段的结果）。

### 9.8 测试

- 新增 test/units.test.js：句末标点切分；收尾引号归前一句；省略号；长句按逗号切开后贪心合并且每块不超过 maxChars（单个分句超长除外）；短单元并进前一个；第一个单元太短时并进后一个；首尾全角空格被去掉且 start 指向第一个非空白字；行内 offset 不连续时 start、end 仍取真实字的 offset；空输入。
- segment：正文段落带 units，标题段落 units 为空数组；跨页段落的 units offset 正确。
- prompt：段落行带 {1}{2} 编号；units 为空时用旧格式；SYSTEM_PROMPT 仍不含变量。
- validate：key 的越界、非整数、数字字符串、重复、乱序；skippable 段落 key 强制为空；缺 key 不算缺失。
- analyzer：结果带 key、spans、chars、keyChars；compact 结果带 spans；promptVersion 不同的旧 session 被丢弃。
- 现有测试按新格式更新，全部通过。

### 9.9 README

"工作方式"里补一句高亮规则：正文只划每段的关键句，可跳过段落变淡，段落类别在侧边栏看；划线占比在调试 tab 看。

## 10. v0.3：三种线型区分划线句的类型

背景：v0.2 的划线全是同一种实线。改成按每一句划线句的内容类型用三种线型，颜色仍然只用一种橙色，不再加颜色。类型按句子判断，不按段落 label：同一段里可以同时有观点句和方法句。

| 类型 id | 名称 | 线型 | 含义 |
|---|---|---|---|
| claim | 观点 | 实线 | 作者的主张、判断、结论 |
| method | 方法 | 波浪线 | 读者可以照着做的做法、步骤、规则、原则 |
| fact | 事实 | 虚线 | 数据、研究结果、案例里的关键事实 |

### 10.1 config.js

新增 `MARK_TYPES`，按上表顺序（也是去重时的优先级）：
`{ claim: { name: '观点', line: 'solid' }, method: { name: '方法', line: 'wavy' }, fact: { name: '事实', line: 'dashed' } }`，并导出 `MARK_TYPE_IDS = ['claim', 'method', 'fact']`。

### 10.2 prompt.js

- `PROMPT_VERSION = 3`。
- 段落输出里的 `key` 从编号数组改成对象：`"key":{"claim":[1],"method":[3],"fact":[]}`。SYSTEM_PROMPT 里说明三类的含义（按上表），同一个编号只能出现在一类里，没有的类给空数组。原有的划线标准、"skippable 为 true 不划"、"全章约五分之一、宁少勿多"保留。
- 示例 json 改成新格式。

### 10.3 validate.js

- 结果里的 `key` 字段改名为 `marks`：`[{ n, type }]`，按 n 升序。
- 解析规则：`key` 是对象时，按 claim、method、fact 的顺序处理三个数组，每个数组沿用现在 toKey 的规则（数字或数字字符串、1 到单元数、去重）；同一个编号出现在多类时保留先处理到的那一类。`key` 是数组时（模型偶尔用旧格式），全部当 claim。其他情况、未知的类型名一律忽略。
- skippable 为 true 或 unitCounts 里没有这个 id 时 `marks` 为 `[]`。

### 10.4 analyzer.js

- 每段结果把 `key` 换成 `marks`；`spans` 改成 `[start, end, type]` 三元组，按 n 的顺序；`keyChars` 不变。
- compactResults 照旧输出 `spans`（现在带 type）。
- `keySentences(p, result)` 返回 `[{ type, text }]`，判断条件从 `result.key` 改成 `result.marks`，type 取自 span 的第三项，缺失时当 claim。
- `summarizeResults` 增加 `byMark: { claim, method, fact }`，统计各类划线句的数量（按 spans 计，缺 type 当 claim）。

### 10.5 content.js

- 每个 span 按 type 画线，三种线都用 SVG 描边（stroke），颜色沿用现在的橙色和不透明度，位置沿用现在的基线下方（`base + fs * keyLineDrop`）。尺寸都按这一行的字号 fs 计，不写死像素：
  - claim：实线，`<line>`，线宽 `0.08 * fs`。
  - fact：虚线，`<line>` 加 `stroke-dasharray`，划 `0.3 * fs`、空 `0.2 * fs`，线宽同上。
  - method：波浪线，`<path>`，振幅 `0.1 * fs`、波长 `0.45 * fs`，用二次贝塞尔（Q 起头、后面接 T）从行首画到行尾，`fill="none"`，线宽 `0.07 * fs`；中心线比另外两种再往下 `0.1 * fs`，避免波峰碰到字。
  - 没有 type 或 type 未知：按 claim 画。
- 尺寸参数放进 HIGHLIGHT，config.js 里的参考副本同步修改。
- 可跳过段落的遮罩和竖条不变。

### 10.6 侧边栏

- 段落卡片的划线句：每句单独一个 span，用 CSS `text-decoration` 画出和正文一样的线型（`underline solid|wavy|dashed`，颜色同橙色），多句之间仍用"……"连接。
- 段落 tab 的工具栏里加一行图例：三种线型各配名称（"观点""方法""事实"），用同样的 CSS 画出来。
- 调试 tab 的统计行加上各类划线句的数量。

### 10.7 测试

- validate：对象格式；旧的数组格式当 claim；同一编号出现在多类时的优先级；未知类型名忽略；越界和非法编号；skippable 为 true 时为空。
- analyzer：spans 带 type、顺序按编号；keySentences 返回 type；summarizeResults 的 byMark；PROMPT_VERSION 为 3。
- prompt：示例 json 是新格式，SYSTEM_PROMPT 仍不含变量。
- 现有测试按新字段更新，全部通过。

### 10.8 README

高亮规则那句改成三种线型的说明。

## 11. v0.4：阅读速度和剩余时间

v0.16 起按第 23 节：进度改按页脚全书页码统计，速度取平均值；本节下面是 v0.4 的原始设计。

目标：阅读器左下角原有一行"当前阅读至37%"，在它后面接一段话：
"，目前阅读速度为 1.8 分钟/页，预计还需要 6.5 小时可以阅读完本书。"
全部在本地计算，不调用模型，不依赖侧边栏是否打开。

### 11.1 口径

- 页：一屏，也就是翻一次页看到的内容（用户确认的口径）。双页并排显示时两个页块合起来算 1 页。代码里叫 screen，显示给用户时叫"页"。
- 可见页：沿用 content.js 的判定（页块与视口交集超过页块面积 30%）。
- 计时只算标签页可见的时间（`document.visibilityState === 'visible'`），切到别的标签页或最小化时暂停。
- 进度百分比：直接读阅读器那行字里的数字，不自己算。

### 11.2 估算方法

阅读速度（分钟/页）：
- 每次可见页集合变化，结算上一屏：上一屏的有效时长就是一个"每屏秒数"样本。
- 只结算"新屏"：上一屏里至少有一个页块是本次页面加载以来第一次出现。往回翻、重看的屏不计入速度，也不计入屏数，避免回看把速度拉偏。
- 每屏秒数小于 `PACE.minSecPerScreen`（3 秒，视为快速翻过）或大于 `PACE.maxSecPerScreen`（600 秒，视为中途离开）时，不计入速度样本；但这一屏照样计入下面的屏数统计。
- 保留最近 `PACE.maxSamples`（30）个样本，取中位数。样本少于 `PACE.minSamples`（3）时不显示速度。

每 1% 对应多少屏：
- 百分比只有整数，所以只在百分比跳变的边界之间计数：从某次 +1 跳变开始，累计看过的新屏数，到下一次跳变时把屏数和百分比增量计入总数（`screens`、`pct` 两个累加值）。
- 页面刚加载或发生跳读后的第一次跳变只用来定起点，不计数（起点位于某个百分比的中间，计进去会偏小）。
- 跳读：百分比一次变化超过 `PACE.maxPctStep`（3）或者变小，起点作废，等下一次跳变重新定起点。
- 累计的百分比增量少于 `PACE.minPct`（2）时不显示剩余时间。

剩余时间（小时）= (100 - 当前百分比) × (screens / pct) × 每屏分钟数 / 60。

注意：窗口大小或字号变化会改变每屏的字数，统计会逐渐适应，不做特殊处理。

### 11.3 文件

- `src/content/pace-core.js`：classic script，纯逻辑，不碰 DOM 和 chrome。定义 `globalThis.DraPace = { createPaceTracker, formatPace, PACE }`。测试里用 `node:vm` 读入这个文件后取 `DraPace`。
  - `createPaceTracker({ now, saved })`：`saved` 是存储里读出来的 `{ samples, screens, pct }`，可以为空。
  - `tracker.view(pageIds, pct)`：可见页集合变化时调用，`pct` 为数字或 null（读不到时）。
  - `tracker.setHidden(hidden)`：可见性变化时调用。
  - `tracker.summary(pct)`：返回 `{ minPerScreen, remainingHours }`，数据不够时对应字段为 null。
  - `tracker.saved()`：返回要持久化的 `{ samples, screens, pct }`。
  - `formatPace(summary, pct)`：返回要显示的文字，开头带"，"：
    - 两个都有：`，目前阅读速度为 1.8 分钟/页，预计还需要 6.5 小时可以阅读完本书。`
    - 剩余不足 1 小时：`……预计还需要 40 分钟可以阅读完本书。`
    - 只有速度：`，目前阅读速度为 1.8 分钟/页，剩余时间还在统计。`
    - 都没有：`，阅读速度还在统计。`
    - 百分比大于等于 100：只显示速度那半句。
    - 分钟/页保留 1 位小数，小时保留 1 位小数，分钟取整。
- `src/content/pace.js`：classic script，整个文件包在 IIFE 里，负责 DOM：
  - 从 content.js 接收位置：不用 document 上的 DOM 事件，因为 document 和页面主世界共享，阅读页自己的脚本也能派发同名事件，伪造 bookKey 往 `chrome.storage.local` 写任意 key，也能污染速度统计。两个 content script 在同一个隔离世界里，共享 `globalThis`，页面脚本访问不到。pace.js 加载时注册 `globalThis.DraPaceSink = { onPosition(bookKey, visiblePageIds) }`；content.js 的 `reportPosition` 在 `send(...)` 之前调用 `globalThis.DraPaceSink && globalThis.DraPaceSink.onPosition(book.key, pos.visiblePageIds)`，外面包 try/catch，pace 出错不能影响 content.js 的上报。pace.js 不再自己算可见页和书 key（避免和 content.js 的判定不一致）。`onPosition` 对参数做校验：bookKey 必须是非空字符串且长度不超过 200，visiblePageIds 必须是字符串数组，不符合就忽略。
  - 找进度那行字：遍历 body 下的文本节点，找包含"当前阅读至"的文本节点，从它的父元素往上最多找 3 层，取第一个 textContent 匹配 `/当前阅读至\s*(\d+(?:\.\d+)?)\s*%/` 的元素作为宿主。缓存宿主，`isConnected` 为 false 时重新找。找不到时不显示，并在控制台打印一次 `[dra] 没找到"当前阅读至"`（只打一次，找到后再丢失时可以再打一次）。
  - 显示：在宿主元素末尾追加 `<span class="dra-pace">`，字体颜色继承宿主。宿主被阅读器重新渲染导致 span 丢失时重新追加。文字没变就不写 DOM。
  - 用一个 MutationObserver 观察 `document.body`（childList、characterData、subtree），去抖约 200ms，不要只观察宿主：阅读器更新百分比时可能整个替换宿主元素，挂在旧宿主上的观察器就失效了。回调里忽略只涉及 `.dra-pace` 自身的变动；之后检查宿主是否还连着、文字有没有变、span 还在不在，需要时重新找宿主、重新追加、刷新文字。
  - content.js 现有的 MutationObserver 也要忽略只涉及 `.dra-pace` 的变动（和现在忽略 `dra-layer` 的做法一样），否则每次刷新速度文字都会触发一次完整 scan。
  - 持久化：`chrome.storage.local` 的 `dra:v1:pace:<bookKey>`，存 `{ samples, screens, pct }`。可见页变化后最多每 5 秒写一次，`pagehide` 时再写一次。换书时（bookKey 变化）先保存旧书，再加载新书。
- manifest.json 的 content_scripts.js 顺序：`pace-core.js`、`pace.js`、`content.js`。content.js 加载时会同步上报一次位置，那时 sink 必须已经注册。
- 阅读器可能晚于位置上报才更新百分比：pace.js 在 DOM 变动后发现百分比变了，用同一组可见页再报给追踪器一次（追踪器对同一组可见页只处理百分比）。
- config.js 加 `PACE` 的参考副本和 `paceKey(bookKey)`；以 pace-core.js 里的为准。

### 11.4 测试

新增 test/pace.test.js（通过 vm 加载 pace-core.js），用注入的 now 模拟时间：
- 中位数和样本上限；少于 3 个样本时速度为 null。
- 小于 3 秒、大于 600 秒的屏不计入速度，但计入每 1% 屏数的统计。
- 隐藏期间的时间不计入。
- 双页并排的一屏只算 1 屏；回看的屏（页块都已出现过）不计入速度和屏数。
- 每 1% 屏数只在两次跳变之间计数；加载后的第一次跳变只定起点；跳读（增量大于 3 或变小）后重新定起点。
- 剩余时间的计算；累计增量少于 2 时为 null。
- formatPace 各种情况的文字。
- saved() 与 createPaceTracker({ saved }) 往返一致。

### 11.5 README

"工作方式"加一句：阅读进度后面显示阅读速度和剩余时间，本地计算，不需要打开侧边栏。

## 12. v0.5：划线配色可切换，阅读页图例

目标：划线的颜色方案可以在侧边栏里切换；阅读页上在"当前阅读至37%…"同一行的右侧显示图例（观点、方法、事实各一个线样）。

### 12.1 三套配色

方案 id 存在设置的 `lineScheme` 里，未知或缺失时按默认方案 red 处理。类型按句子判断，仍是 claim 观点、method 方法、fact 事实。

| id | 侧边栏显示名 | claim 观点 | method 方法 | fact 事实 | 基础不透明度 | 线宽（倍字号） |
|---|---|---|---|---|---|---|
| classic | 单色线型 | 214,120,0 实线 | 214,120,0 波浪线 | 214,120,0 虚线 | 0.85 | 实线和虚线 0.08，波浪线 0.07 |
| red（默认） | 红蓝灰 | 200,72,48 实线 | 40,108,200 实线 | 120,120,120 实线，不透明度再乘 0.7 | 0.75 | 0.07 |
| orange | 橙蓝灰 | 214,120,0 实线 | 40,108,200 实线 | 120,120,120 实线，不透明度再乘 0.7 | 0.75 | 0.07 |

几何参数三套共用：keyLineDrop 0.2、dash 0.3、dashGap 0.2、wavyAmp 0.1、wavyWave 0.45、wavyDrop 0.1，都以字号的倍数计。

### 12.2 单一来源和接入

- `src/content/line-style.js`：classic script，纯数据和纯函数，定义 `globalThis.DraLineStyle = { SCHEMES, SCHEME_IDS, DEFAULT_SCHEME, GEOMETRY, resolveScheme, typeStyle, wavyPath }`。`typeStyle(方案, 类型)` 返回 `{ rgb, opacity, line, width }`，opacity 已经乘好；类型未知时按 claim。`wavyPath` 从 content.js 搬来，正文划线和图例共用。
- content.js、legend.js、侧边栏都只从这里读颜色、线型、线宽和几何参数。config.js 里没有副本：`MARK_TYPES` 只留名字，`HIGHLIGHT` 只留遮罩和竖条。
- 设置新增 `lineScheme`（默认 `'red'`）和 `legend`（默认 `true`）。
- manifest 的 content_scripts 顺序：`line-style.js`、`pace-core.js`、`legend.js`、`pace.js`、`content.js`。侧边栏页面在 module 脚本之前用 `<script>` 加载 line-style.js。
- content.js：设置里的 `lineScheme` 变化时清空已画记录并全部重画；方案同时记在 over 层的 `data-scheme` 上，重画的判断同时比较 `data-bg` 和 `data-scheme`，因为 init 里第一次扫描早于设置读回来，那时画的是默认方案。
- 侧边栏：toggles 一行加"图例"复选框和"配色"下拉框；划线句和工具栏图例（`markSpan`）用 `typeStyle` 设置 `text-decoration` 的线型和颜色；`.legend` 和 `.keyline` 的橙色文字改成中性灰。

### 12.3 阅读页图例

内容：四项文字，依次是观点、方法、事实、重点（"重点"是 v0.8 加的，见 15 节），每项文字下面画一条线样，和正文里线画在字下面的样子一致；线样用当前方案的颜色、不透明度和线型。线样是 inline SVG，绝对定位挂在名字下面（中心对齐名字那一行的底边，水平居中），不占布局高度，所以名字仍和进度文字竖直居中对齐；宽度等于名字的宽度（每字 1em），高度刚好装下线再上下各留 1px。尺寸按参考字号 `max(16, 图例字号 x 1.25)` 乘几何参数和方案线宽，线宽不小于 1.2px；保证波浪线至少 2 个完整波形、虚线至少 3 段，字号很小时线样会比名字宽一点，这时项的最小宽度取线样宽度，名字居中。各项之间 1.2em，免得相邻两项的下划线看起来连成一条。

最初的版本是"线样 + 文字"并排，线样宽约 2.4em，线画在 0.75em 处，看起来像是对不齐文字的一段短线，四项也偏宽；v0.9 之后改成线在字下面，图例宽度大约减半，和阅读速度放不下同一行而隐藏的情况也随之减少。

显示条件，同时满足才显示，否则移除：找得到"当前阅读至"的宿主；设置 `highlight !== false`；设置 `legend !== false`；DraLineStyle 和 DraLegend 都存在；设置已经读回来（避免用户关掉图例后每次刷新都闪一下）。不依赖阅读速度的统计是否已有数据。

位置：阅读器的 DOM 结构没有在浏览器里验证过，所以不把图例插进宿主或它的父元素靠 CSS 排版，而是追加到 body 上，`position: fixed` 浮在进度文字所在行的右边。

- 元素是 `div`，类名 `dra-pace dra-legend`。带 `dra-pace` 是为了让 content.js 和 pace.js 现有的"忽略自己的变动"过滤把它算作自己的变动。被阅读器冲掉后，下次 render 重新追加。
- 字体、字号、颜色取宿主的 computed style；每个元素先 `all: initial`，避免阅读器的全局样式影响。
- 竖直方向：以进度文字第一行的矩形为准，图例竖直居中对齐它。第一行矩形取宿主里"当前阅读至"这几个字的 Range 的第一个矩形，取不到时用宿主的第一个矩形。
- 水平方向左右对称：图例右边缘离页面区域右边缘的距离，等于进度文字左边缘离页面区域左边缘的距离。页面区域是 pace.js 最近一次收到的可见页块 id 的矩形并集（跳过找不到的和宽或高为 0 的）。进度文字左边缘不在 `[区域左 - 4px, 区域右)` 里，或者没有页面区域时，按视口对称（视口宽度取 `document.documentElement.clientWidth`）。
- 放不下：图例左边缘小于"这一行上进度文字和速度文字 span 的右边缘 + 1em"，或者小于 0 时，设为 `visibility: hidden`，并在控制台打印一次 `[dra] 图例和阅读速度放不下同一行，先不显示`；恢复放得下时重新显示。

重新定位的时机（都在 pace.js 里）：render、翻页（onPosition，另外 350ms 后再来一次，等翻页动画结束）、window 的 resize、scroll（capture 加 passive，requestAnimationFrame 节流，只用缓存的宿主，不重新遍历 DOM）、设置变化。扩展被重新加载或卸载（stop）时移除图例并解绑这些监听。

与两个 MutationObserver 的关系：content.js 观察 style 属性，图例每次重新定位都会改自己的 style，所以 `isOwnMutation` 把目标在 `.dra-pace` 里面（含自身）的 attributes 变动算作自己的，childList 变动的目标在 `.dra-pace` 里面时同样；pace.js 的观察器不看属性，图例被追加算自己的变动，被移除时多触发一次幂等的 render，不会循环。

纯几何（`placeLegend`、`sampleGeometry`、`unionRect`、`rowRight`）放在 legend.js 里导出，供 node 测试；DOM 部分是同一个文件里的 `update`、`remove`。

### 12.4 要在浏览器里验证的点

- 宿主结构：pace.js 找到的宿主元素是不是只含"当前阅读至37%"这一行；这一行的文本节点和百分比是不是在同一个文本节点里。
- 页面区域取法：可见页块（`div.book-chapter-wrapper > div[id]`）的矩形是不是就是页面内容区域；双页并排时并集是不是两页合起来；翻页动画进行中取到的矩形是否稳定（目前靠翻页后 350ms 的再定位兜底）。
- 和阅读器底栏其他元素是否重叠：底栏右侧有没有别的按钮、页码、进度条之类，图例的右边缘是按页面区域对称算的，不知道这些元素的位置。
- 窄窗口：速度文字很长或窗口很窄时，图例是否按预期隐藏，控制台是否有那条提示。
- body 或祖先元素有没有 transform、filter：有的话 `position: fixed` 会相对它定位，图例位置会偏。
- 阅读器切换主题（白、米黄、护眼绿、夜间）后，图例文字颜色取自宿主，是否仍然清楚。

### 12.5 测试

- line-style：三套方案三类都有 rgb、opacity、line、width；`resolveScheme` 对未知值和缺失值返回 red；fact 的不透明度在 red 和 orange 里乘了 0.7；`DEFAULT_SETTINGS.lineScheme` 在 `SCHEME_IDS` 里；文件不含 import 和 export。
- legend：`placeLegend` 有页面区域时左右对称、文字在区域外或没有区域时按视口对称、与速度文字重叠或左边缘为负时不显示；`sampleGeometry` 的最小波形数和虚线段数；`unionRect`、`rowRight`；`LEGEND_ITEMS` 与 `MARK_TYPES` 一致。
- manifest：content_scripts 的顺序；每个脚本用到的全局对象，提供它的脚本排在前面。

### 12.6 README

"工作方式"里的高亮规则改成三套配色；目录补上 line-style.js 和 legend.js；验证步骤和设置说明补上"配色"和"图例"。

## 13. v0.6：要点按范围显示，边读边记，攒够或读到章末自动整理，术语按整本书缓存

v0.19 去掉了自动整理（中途整理、章末整理、mergePoints、MERGE_PROMPT、chapterEnded、nextConsolidation 等），只保留手动的"生成本章清单"，见第 26 节。下面是 v0.6 当时的设计，原文没有改。

目标：要点页可以切换"本屏、本屏 + 上屏、本章"三种范围，默认"本屏 + 上屏"，记住上次的选择；要点边读边记，长章节攒够 8 条就自动整理一次，读到章末再整理全章一次；术语整本书只解释一次。

### 13.1 已确认的需求

- 跨章节：本屏和本屏 + 上屏按页取，横跨两章时两章的要点都显示，先列前一章；"本章"以屏幕上第一页所在的章为准（content.js 上报的 chapterId 已经是这个规则）。
- 本章要点边读边记：只收已经看过的屏里的要点，阅读器预加载、还没读到的不显示。
- 长章节：看过的、还没整理的要点攒到 8 条，自动整理一次"到目前为止"。
- 章末：读到章节结尾时自动整理全章一次；一章看过的要点不超过 3 条时不整理。
- 术语按整本书缓存，一个术语整本书只解释一次；术语页显示当前范围文字里出现的术语，包括前面章节解释过的。

### 13.2 数据

- session.keyPoints：`[{ point, ids }]`，ids 是要点出自的段落 id。段落 id 是 `'p' + 章内字节偏移`，不同章之间会重复，所以凡是跨章的地方都以（章节 id，段落 id）为键，要点放在各自章的 session 里。
- session.rolling：`{ points, covered, at }`，中途整理的结果。covered 是已经被整理进去的要点文字。
- session.checklist：`{ overview, checklist, covered, chapterEnd, at }`。covered 是生成时这一章看过的要点文字；chapterEnd 在自动的章末整理里为 true，手动按钮为 false。
- session.terms 不再写入，normalizeSession 仍保留这个字段，免得旧数据报错。
- `dra:v1:terms:<书key>`：`{ items: [{ term, explain, chapterId, at }] }`，整本书一份，上限 2000 条，超出丢弃最旧的。
- `dra:v1:seen:<书key>:<章节id>`：一章里看过的段落 id（字符串数组）。它是阅读记录，不是分析结果，"清除本章缓存"不清它。
- 设置 `pointsScope`：`screen`、`screen2`、`chapter`，默认 `screen2`，未知值按默认处理。
- config.js 的 ANALYZE 增加：`maxTerms: 2000`、`maxKnownTerms: 50`、`mergeThreshold: 8`、`checklistMinPoints: 3`；LIMITS 增加 `keyPoint: 60`。

### 13.3 提示词（PROMPT_VERSION 改为 4）

- keyPoints 改成 `[{ "point": "……", "ids": ["p8426"] }]`：ids 是这条要点出自的段落 id 数组，至少一个，只能是本批发送的 id。
- terms 说明加一句：用户消息里列出的"已解释过的术语"不要再输出。
- `buildBatchMessage` 增加参数 `knownTerms`（字符串数组）。不为空时，在段落正文之后、`BATCH_TAIL` 之前加一行：`以下术语前面已经解释过，这一批不要再放进 terms：A、B、C`；为空时消息和以前逐字相同。名单只放在每批的 user 消息里，SYSTEM_PROMPT 保持固定常量，才能命中前缀缓存。
- 中途整理用单独的 `MERGE_PROMPT` 和 `buildMergeMessage({ previous, added })`，是独立的一次请求，messages 只有 system 和 user 两条，不进章节对话。输出 `{"points":[{"point":"……","ids":["p……"]}]}`，最多 5 条，每条不超过 40 字，ids 只能取自输入里出现过的 id。请求带 `response_format: json_object`，所以 MERGE_PROMPT 里明确写"输出 json"并给出示例。
- 整理消息每条要点占一行，段落 id 放在行末的括号里（`1. 要点文字（p100、p200）`）。行首不能是 `[p…]`，也不含"要点清单"：前者是批次消息的段落行格式，后者是清单请求的标记，测试里的 mock 靠它们区分请求类型。

### 13.4 校验

- `validateBatch(value, expectedIds, unitCounts, knownIds)`：keyPoints 返回 `[{ point, ids }]`。ids 只保留本批 expectedIds 或 knownIds 里的，去重；knownIds 是这一章前面批次已有结果的段落 id，因为模型常会引用前面批次的段落。过滤后为空（包括旧格式的字符串）时，ids 设为本批第一个段落的 id，否则这条要点在任何范围里都匹配不上，等于丢了。point 为空的丢弃，超过 60 字的截断。
- `validateMerge(value, knownIds)`：返回 `[{ point, ids }]`，ids 只保留 knownIds 里的。

### 13.5 analyzer

- 要点合并：按 point 文字去重，文字相同的把 ids 并起来。
- 术语缓存：第一次用到时从存储读进内存，同一个 analyzer 里只读一次，并发的两个章节流程共用这份内存数据，改完整体写回。每批发送前，算出缓存里匹配键出现在本批正文里的术语（最多 50 个）列进 user 消息；每批返回后，匹配键不在缓存里的新术语追加进缓存。匹配键是术语去掉末尾括号部分（全角或半角），ASCII 字母不区分大小写。对外有 `terms()`（同步，没读进内存时是空数组）和 `loadTerms()`（异步）。`clearChapter` 同时删掉缓存里这一章解释过的术语，重新分析时可以再解释一次。
- `mergePoints(chapterId, { previous, added })`：发一次独立请求，用量计入这一章，日志 kind 为 `'merge'`。成功时写 `session.rolling`，其中 covered 等于写入时最近一次整理的 covered 加上这次 added 的文字；失败时不改 rolling。返回 `{ ok, error }`。
- `generateChecklist(chapterId, paragraphs, { chapterEnd, covered })`：清单请求仍不追加进 session.messages。这一章已经有章末清单（chapterEnd 为 true）时，手动重新生成也保留 true，否则自动的章末整理会再来一次。

### 13.6 src/lib/points.js（纯函数，node 里单测）

- `pageOrder`、`chapterOrder`、`compareChapters`：页 id 和章节排序（章节按 id 里的数字，不按字典序）。
- `screenScope(scope, visiblePageIds, pagesByChapter)`：screen 取可见页；screen2 取可见页加上它们前面按书序紧挨着的、数量相同的页，可以跨到上一章末尾，只用已加载的页。
- `paragraphsOnPages`、`pointsForParagraphs`：按页取段落，按段落取要点（按 ids 里最小的段落位置排序）。
- `termKey`、`termsInText`：术语匹配。
- `chapterEnded`：下面任一条成立就算读到章末：可见页里有这一章已知的最后一页，并且已加载了更靠后章节的页；可见页里同时有这一章和更靠后章节的页；上一次所在的章就是这一章，并且现在在它后面的章节。
- `latestSummary(session)`：rolling 和 checklist 里 at 较新的那个，统一成 `{ kind, points, covered, chapterEnd, overview, at }`。`uncoveredPoints`：看过的要点里文字不在 covered 里的。
- `nextConsolidation`：中途整理和章末整理的触发条件放在这里，侧边栏只负责取数和执行（这是方案之外增加的，为了让触发条件能单测）。已经有 chapterEnd 为 true 的清单时都不再整理；章末整理要求读到章末、没失败过、看过的要点严格多于 3 条；中途整理只对当前章，要求没覆盖的要点达到 8 条，并且比上次失败时的数量多。

### 13.7 侧边栏

- 看过的段落：每次位置更新（以及页数据比位置晚到时补记一次），把可见页上的段落并进所在章的集合，写入 seen key，去抖约 1 秒；写入前先把存储里已有的读回来合并，读取失败时不写。
- 要点页：顶部三个选项按钮。本屏和本屏 + 上屏按范围内的页取要点，术语取范围内文字里出现的；范围内段落都没有结果时显示"还没分析到这里"，否则没有要点时显示"这一屏还没有要点"。"本章"显示最近一次整理（标题是"本章整理"，手动生成的加注"手动生成"；中途整理的标题是"到目前为止"）、"之后记下的"（看过的要点里文字不在最近一次整理的 covered 里的，有整理时默认折叠，标题带条数）、默认折叠的"阅读中记下的全部"、这一章看过的文字里出现的术语。render 每次重建 DOM，折叠块的展开状态记在 state.ui 里。
- 自动整理（canAuto() 为真时）：检查放进去抖约 1 秒的 maybeConsolidate，只在位置更新之后和 runAnalyze 完成之后调用；不放进 render，也不挂在 analyzer 的 onChange 上（每次 persist 和每次 inflight 变化都会触发它）。同一章同时只跑一个整理（中途整理、章末整理和手动生成清单共用一个集合），集合的键带书 key，因为章节 id 在不同书里会重复。章末整理失败后不自动重试，等用户手动点按钮；中途整理失败后，没覆盖的要点增加了才再试。
- 手动"生成本章清单"：带上生成时看过的要点作为 covered（不带的话，这些要点会被当成还没整理，马上又触发一次中途整理），chapterEnd 为 false，所以不会挡住之后读到章末时的自动整理；成功后切到"本章"范围，因为清单只在那里显示。
- 调试 tab 的类型列：批次、清单、整理。

### 13.8 已知局限和要在浏览器里验证的点

- 段落如果从一个还没加载的页开始，加载后它的 id（起始偏移）会变，所以"看过的"集合在页边界附近可能漏掉个别段落。
- `chapterEnded` 的第一条依赖阅读器怎么预加载：如果阅读器在读到章末之前就把下一章的页加载进来，而这一章的最后一页又已经可见，会触发得偏早。手动按钮生成的清单不会挡住之后的自动章末整理，而且章末整理之后记下的要点始终显示在"之后记下的"里，不会丢。要用真实的预加载行为验证。
- 从目录或进度条跳到别的章，会让上一次所在的章被当成读完，如果那一章看过的要点多于 3 条会做一次章末整理。
- 模型常给出不在本批里的 id，已经按 knownIds 放宽；仍然给不出有效 id 的要点会记在本批第一个段落上，位置可能不准。

### 13.9 测试

- points：每个函数的正常情况和边界：跨章的 screen2、第一页没有上一屏、页 id 解析失败、chapterEnded 的三种情况和不成立的情况、括号术语的匹配、latestSummary 选较新的那个、uncoveredPoints 在 summary 为 null 时全部返回、nextConsolidation 的各个条件。
- prompt：PROMPT_VERSION 为 4；knownTerms 为空时消息和原来逐字相同，不为空时名单行在 BATCH_TAIL 之前；SYSTEM_PROMPT 不含变量也不含名单；MERGE_PROMPT 不含变量、包含 json 和示例；buildMergeMessage 的格式。
- validate：keyPoints 对象格式，ids 过滤到本批和 knownIds，兜底到本批第一个段落，字符串兼容；validateMerge 过滤 ids。
- analyzer：要点去重时 ids 并集；knownTerms 只含本批正文里出现的缓存术语；新术语写进 termsKey；术语缓存只读一次、上限、clearChapter 删掉这一章的术语；mergePoints 成功写 rolling、失败不改；generateChecklist 写入 chapterEnd 和 covered。
- 侧边栏没有单测（依赖 DOM 和 chrome API），开发时用假 DOM、假 chrome、假 fetch 做过冒烟：位置更新、中途整理失败后的不重试、章末整理、跨章的本屏 + 上屏、手动清单。

### 13.10 README

工作方式补上要点范围、自动整理和术语缓存；存储补上 terms、seen 两个 key；目录补上 points.js；验证步骤补上要点页的检查；已知待验证项补上 chapterEnded 的预加载依赖。

## 14. v0.7 阅读速度只在前台时计时

v0.16 起计时条件按第 23 节：窗口失去焦点不再暂停，改为每屏最多算 5 分钟；本节下面是 v0.7 的原始设计。

目标：只有阅读页在前台、没被别的应用挡住时才计阅读速度。切到别的页面、切到别的应用、锁屏、电脑休眠时，计时自动暂停。
v0.4 只看 `document.visibilityState`，切标签页和最小化已经会暂停，切到别的应用、锁屏和休眠没有处理。

### 14.1 计时条件

`active = 页面可见 && 窗口有焦点 && 没有锁屏`。三个来源：

- 页面可见：`document.visibilityState`，pace.js 自己监听 `visibilitychange`（同 v0.4）。
- 窗口有焦点：看阅读页所在的 Chrome 窗口是不是当前的焦点窗口，不看页面本身有没有焦点。点侧边栏、点地址栏时页面会失去焦点，但用户仍在读书，不能暂停；切到别的应用、或者切到别的 Chrome 窗口时暂停。
- 没有锁屏：`chrome.idle` 的状态只认 `locked`。`idle`（一段时间没有键鼠操作）不算暂停，读一屏几分钟不碰键盘鼠标很正常。

窗口焦点和锁屏只有后台脚本能收到事件，所以由 background.js 监听、发消息给阅读页。

### 14.2 后台和阅读页之间的消息

- manifest 的 permissions 加 `idle`。
- background.js 在顶层同步注册（service worker 的要求）：
  - `chrome.windows.onFocusChanged`：参数是焦点窗口 id，切到别的应用时是 `WINDOW_ID_NONE`（-1）。锁屏状态用 `chrome.idle.queryState(60)` 补上。
  - `chrome.idle.onStateChanged`：参数是 `active`、`idle`、`locked`。焦点窗口用 `chrome.windows.getLastFocused()` 补上，`focused ? id : WINDOW_ID_NONE`。
  - 补齐另一半状态后，对 `chrome.tabs.query({ url: 'https://*.dedao.cn/*' })` 查到的每个标签页发 `{ type: 'dra:attention', focused, locked }`，`focused` 是这个标签页所在的窗口是不是焦点窗口。没有内容脚本的标签页会报错，忽略。事件按到达顺序串行处理，避免先发生的事件后发出消息，让阅读页收到过期的状态；另一半状态查不到时这次不发。
  - `chrome.runtime.onMessage`：阅读页刚加载时发 `{ type: 'dra:attention?' }`，后台按 `sender.tab.windowId` 回复同样格式的状态；查不到时回 `null`。只回应本扩展内容脚本发来的询问（`sender.id` 等于本扩展 id，且有 `sender.tab`），其他消息返回 false，不影响 content.js 发给侧边栏的位置和页数据。
  - 现有的 `setPanelBehavior` 逻辑不动。
- "给定标签页所在窗口、焦点窗口 id 和 idle 状态，算出消息"是纯函数 `attentionMessage`，放在 `src/lib/attention.js`（ES module，不碰 chrome），background.js import，node 测试直接测。内容脚本不能 import，pace.js 里有两个消息类型字符串的副本，测试对照检查。
- pace.js 的 `chrome.runtime.onMessage` 监听只处理 `type` 为 `dra:attention` 的消息：`sender.id` 必须等于 `chrome.runtime.id`，`focused` 和 `locked` 必须是布尔值，否则忽略。其他消息不处理、不调用 `sendResponse`、返回 false，不影响 content.js 自己的消息处理。
- 询问的回复比后台推来的状态晚到时，回复是旧的，丢弃。问不到（报错、没回复、格式不对）时保持默认值：`focused = true`、`locked = false`，这样插件出问题时行为和以前一样（只看页面可见）。

### 14.3 休眠

电脑休眠时页面里的定时器也停了，没有事件可以收，只能事后发现。

- 计时期间（active 为真）pace.js 每 5 秒记一次时间 `lastBeat`（心跳）；active 变为假时停掉心跳。
- 距离上次心跳超过 30 秒就判定休眠过：先 `tracker.setHidden(true, lastBeat)`，在上次心跳的时间点暂停，再 `tracker.setHidden(false, now)`，从现在恢复，中间那段不计。
- active 由假变真时把 `lastBeat` 重置为现在。暂停期间心跳停了，不重置的话恢复后的第一次检查会把暂停的那段误判成休眠。
- 休眠检查（`checkGap`）不只在心跳里做：醒来后第一个到达的事件可能是翻页、可见性变化，或者后台的锁屏、焦点消息（合盖时的锁屏事件醒来才处理）。这些事件处理前都先检查一次，否则追踪器会按现在的时间暂停或结算上一屏，把休眠的那段算进去，之后心跳停了也就查不出来。
- 心跳间隔 5 秒和休眠阈值 30 秒是 pace.js 里的常量，不放进 pace-core.js 的 `PACE`（config.js 里有它的参考副本）。
- 心跳期间页面在前台，浏览器不会限流定时器；暂停期间不跑心跳。

### 14.4 文件

- `src/content/pace-core.js`：`setHidden(value, at)` 增加可选参数 `at`（毫秒时间戳），缺省或不是有限数字时用 `now()`。暂停时累计到 `at` 为止（`Math.max(0, at - startedAt)`，`at` 早于这一屏开始时加 0），恢复时从 `at` 开始计。重复设置同一个值仍然没有效果。其他统计逻辑不动。
- `src/content/pace.js`：状态 `visible`、`focused`、`locked` 汇总成 `active`，`active` 变化时调用 `tracker.setHidden(!active)`；tracker 刚建好时也用 `!active` 初始化；心跳和休眠检查；消息监听和询问。状态真的变化时用 `console.info` 打一行日志：`[dra] 计时暂停：窗口失去焦点`（原因可以是页面不可见、窗口失去焦点、屏幕已锁定，多个用顿号连接）、`[dra] 计时恢复`、`[dra] 检测到休眠 N 秒，这段不计`。`stop()` 时清掉心跳定时器，解绑 `chrome.runtime.onMessage` 监听。
- `src/background.js`、`src/lib/attention.js`、`manifest.json`：见 14.2。

### 14.5 测试

- pace-core：`setHidden(true, at)` 暂停在过去的时间点，之后那段不计；`setHidden(false, at)` 从 `at` 开始计；`at` 早于这一屏开始时加 0；`at` 缺省或不是数字时用现在；同一个值重复设置时带不带 `at` 都没有效果；原有测试全部通过。
- attention：焦点窗口就是阅读页所在窗口时 `focused` 为 true；`WINDOW_ID_NONE`、别的窗口、阅读页所在窗口未知时为 false；`locked` 只在 `locked` 状态为 true；pace.js 里的消息类型字符串与 attention.js 一致。background.js 用假的 chrome 对象驱动：监听同步注册、焦点和锁屏变化各自补齐另一半状态、每个阅读页收到自己的状态、发消息报错不影响其他标签页、另一半状态查不到时不发、事件按顺序处理、询问的回复和对其他消息及来源不对的询问的处理。
- pace.js 用假的 document、chrome、时钟和定时器加载：基线、窗口失去焦点、锁屏、页面不可见、几个原因叠加、一开始就不可见、追踪器还没建好时暂停、休眠（心跳先发现，或者翻页、可见性变化、后台消息先到）、间隔不到 30 秒不算休眠、不可信的消息、询问的各种回复、迟到的回复、`stop()` 之后没有残留的监听和定时器。
- manifest：permissions 含 `idle`；content_scripts 的顺序不变；后台脚本 import 的文件都存在。

### 14.6 要在浏览器里验证的点

- 切到别的应用、锁屏、合盖后，阅读页的 Console 里应该看到一行暂停和一行恢复的日志；合盖较长时间后可能还有"检测到休眠"。暂停原因的文字取决于哪个事件先到：锁屏时浏览器可能先把页面判成不可见，再收到 `locked`，所以可能写"页面不可见"而不是"屏幕已锁定"；合盖也可能只看到锁屏的暂停和恢复，没有"检测到休眠"。
- 只关闭显示器、没有锁屏也没有休眠时不会暂停（只有 `locked` 算暂停）；这种情况靠每屏 600 秒的上限，不让特别长的一屏进入速度样本。
- background.js 现在有 `chrome.runtime.onMessage` 监听，内容脚本发给侧边栏的位置和页数据也会唤醒 service worker；这些消息没有人回复时，发送方看到的错误文字不同，发送方都已经忽略错误。
- `windows.onFocusChanged` 在有的平台上，切换 Chrome 窗口时会先给一次 `WINDOW_ID_NONE` 再给新窗口 id，日志里会出现一对很短的暂停和恢复，不影响统计。
- 分离出来的 DevTools 是单独的窗口：点进去时阅读页所在的窗口失去焦点，计时暂停。需要在 Console 里看日志时，把 DevTools 停靠在阅读页所在的窗口里。
- 合盖时的 `locked` 事件有可能醒来才到，这种情况靠休眠检查兜底。
- service worker 被回收后，事件能不能把它重新唤醒、阅读页的询问能不能正常得到回复。

### 14.7 README

验证步骤补一条：切到别的应用、锁屏、合盖后，Console 里应该看到暂停和恢复的日志；目录里 background.js 的说明、新增 attention.js。

## 15. v0.8：划线按重要度分级，比例由插件控制，核心句换颜色

背景：用户反馈这本书几乎整页都被划线（约 95%），设计目标是五分之一。原因有两个：一是比例只写在提示词里，插件不检查，模型实际不遵守；二是模型在回答"这句属于哪一类"，这本书几乎每句都算观点、方法或事实。

### 15.1 已确认的改法

1. 模型给每个值得划线的句子标重要度，分 1、2、3 级。
2. 插件按重要度从高往低选句子，直到划线字数达到目标比例（默认 20%，用户可调）。比例在画线时计算，调整比例不用重新分析。
3. 3 级（一节里的核心句，比如定义、结论、主旨）不加粗，改用单独的颜色。

### 15.2 提示词（PROMPT_VERSION 改为 5）

v4 还没有在用户的浏览器里用过，但为了安全仍然升到 5。

- key 的格式：claim、method、fact 仍然是纯编号数组；另加两个编号数组 top 和 minor，如 `{"claim":[1,4],"method":[3],"fact":[],"top":[1],"minor":[3]}`。top 放 3 级，minor 放 1 级，两个都不在的按 2 级。不用二元组：二元组会让每个划线句的输出变长，而输出占成本的大头。
- 重要度定义写进 SYSTEM_PROMPT：3（top）是这一节的核心句，给核心概念下定义、全节的结论或主旨，一节通常只有 1 到 2 句，很多段落一句都没有；2（默认）是这一段的要点句，只读它就能知道这段说了什么；1（minor）是有用但次要，可划可不划。
- top 和 minor 里的编号必须同时出现在 claim、method、fact 之一里（方案之外增加的一句）：校验时只在 top 或 minor 里出现的编号会被忽略，不说清楚的话，模型最重要的句子可能因为漏标类型而消失。
- 删掉"全章划线的字数大约占正文的五分之一"，比例改由插件控制。保留选择性约束：铺垫、过渡、例子的经过、重复的话不划，一段通常只划一两句，宁少勿多。模型多给的句子插件会截掉，但输出照样计费，所以不鼓励模型多给。
- 其他规则不变：skippable 为 true 的段落不划，同一编号只能出现在一类里。

### 15.3 校验（validate.js）

`toMarks` 返回 `[{ n, type, level }]`：类型数组的处理保持现状（编号范围、去重、类型优先级 claim > method > fact、纯数组按 claim）；level 是编号在 top 里为 3，在 minor 里为 1，否则为 2；同时在 top 和 minor 里时按 3。top、minor 里出现但不在任何类型数组里的编号直接忽略；top、minor 不是数组或缺失时当空数组。纯数组格式的 key 全部是 2 级。

### 15.4 分析器（analyzer.js）

- spans 改为 `[start, end, type, level]`。
- 每个结果加 `batch` 字段：同一次成功请求写入的段落 batch 相同。用 session 里递增的计数器 `session.batchSeq`，新建时为 0，normalizeSession 里补默认值，并且不小于已有结果里最大的 batch。请求被截断后拆成两半重试时，两半各算一批；失败的请求不占批号，缺失后重试的段落进入新的一批。
- compactResults 带上 batch（旧结果没有 batch 就不写这个字段）和带 level 的 spans。
- `keySentences` 返回 `[{ type, level, text }]`，span 缺第四项或不是 1、2、3 时按 2 级。
- `summarizeResults` 增加 `byLevel: { 1, 2, 3 }`；原有的 `ratio`、`keyChars`、`chars` 保持，含义是候选划线占比（模型给出的全部划线句的字数除以正文字数）。实际划线占比由侧边栏用选句函数另算。

### 15.5 选句（新的 classic script：src/content/mark-select.js）

写法照 line-style.js：IIFE，设置 `globalThis.DraMarkSelect`，不碰 DOM 和 chrome，测试用 node:vm 读入。content.js 和侧边栏共用，所以正文和卡片里的划线句始终一致。manifest 的 content_scripts 里紧跟 line-style.js，侧边栏页面在 module 脚本之前加载。

导出：`DEFAULT_RATIO`（0.2）、`RATIO_OPTIONS`（设置里下拉框的选项）、`resolveRatio`、`selectSpans(results, ratio)`、`measureSpans(results, selected)`（其中 `RATIO_OPTIONS`、`resolveRatio`、`measureSpans` 是方案之外增加的，为了让内容脚本和侧边栏用同一套比例规则，并让占比的算法可以单测）。

`selectSpans(results, ratio)`：results 是 compactResults 的结构 `{ 段落id: { start, end, label, skippable, batch, spans } }`，返回 `{ 段落id: 保留的 spans 数组 }`，每个有效的段落 id 都有一项，保留的 spans 保持原来的先后顺序。规则：

- 按 batch 分组，每组单独算；没有 batch 字段的结果（v0.8 之前的旧结果）合成一组。各自成组的话，每组第一个候选总是保留，旧结果会每段都有划线，比例不起作用。
- 预算 = 比例 x 这一组所有段落的 (end - start)。单位用字节，spans 也是字节 offset，中文为主时字节比例约等于字数比例。可跳过的段落也算进分母，但它们没有候选。
- 所有候选（含 3 级）都受预算约束，比例是硬上限。例外：每组排序第一的候选总是保留，即使超出预算，保证每一批至少有一句划线；它占用的长度同样从预算里扣掉。
- 候选依次排序：重要度从高到低；所在段落的 label（core 最先，然后 evidence，然后 example，其余最后）；句子长度从短到长；起始位置从前到后。依次放进去：放得下就保留，放不下就跳过，继续看后面更短的。放得下的比较带 1e-9 的容差，免得浮点误差丢掉刚好放得下的句子。
- 畸形的 span（不是数组、起止不是有限数、长度不为正）忽略；level 缺失或不是 1、2、3 按 2 级。
- ratio 不是有限数，或者不在 (0, 1] 内时，按默认 0.2 处理。

为什么按批而不是按整章：整章算的话，后面的批次分析完会改变前面页上已经画好的线，正在读的这一页的划线会变。批次分析完就不再变，所以按批选出的结果是稳定的。

`measureSpans(results, selected)` 返回 `{ spanBytes, totalBytes, ratio }`：保留的划线句字节数合计、所有段落（含可跳过的）字节数合计、两者之比。

### 15.6 配色和画线

- line-style.js：每套方案加 `top: { rgb, opacity }`，和 `types` 并列（不放进 types，因为 types 的键就是三类划线类型；也不叫 core，段落标签里已经有 core）。三套都先用紫色 `128,64,192`，不透明度 0.9。`typeStyle(schemeId, type, level)` 增加 level 参数：level 为 3 时 rgb 和 opacity 取 top 的（不再乘方案的基础不透明度和 opacityScale），线型和线宽仍按类型。不加粗。
- content.js：画线前用 `DraMarkSelect.selectSpans` 选出要画的 spans（同一个结果对象和比例只算一次，用 WeakMap 缓存），按 span 的 level 取样式。设置里读 `markRatio`，变化时与 lineScheme 一样清空已画记录全部重画；比例同时记在 over 层的 `data-ratio` 上，重画的判断同时比较 `data-bg`、`data-scheme` 和 `data-ratio`，因为 init 里第一次扫描早于设置读回来，那时画的是默认比例。没有找到 DraMarkSelect 时不画线（和没有 DraLineStyle 时一样），其余功能照常。
- legend.js：图例加第四项"重点"，线样用 top 的颜色加实线（`{ type: 'claim', name: '重点', level: 3 }`，claim 在三套方案里都是实线）。LEGEND_ITEMS 与 config.js 的对照测试改为：前三项仍对照 MARK_TYPES，"重点"单独检查。
- 侧边栏：`markSpan(type, text, level)`，level 3 用 top 颜色；工具栏图例加"重点"；段落卡片里的划线句只显示 selectSpans 选中的（把 `{ ...result, spans: 选中的 }` 传给 keySentences）。

### 15.7 比例设置

- `DEFAULT_SETTINGS.markRatio = 0.2`。
- 设置 tab 加下拉框"划线比例"，选项 10%、15%、20%、25%、30%、40%；改动后立即 saveSettings，不走"保存"按钮；设置里的值不在选项里时按 20% 显示。
- 调试 tab 的统计显示：候选划线占比（按字数，模型给出的全部候选）、实际划线占比（按当前比例选句之后，用 measureSpans 按字节算，并写出设定比例）、各级候选数量。两个占比的单位不同：字数和字节在中文为主时比例接近但不相等；实际占比用字节，是因为选句的预算也是字节，这样才和设定值可比。

### 15.8 测试

- mark-select（新增 test/mark-select.test.js）：3 级优先进入但同样受预算约束；每组排序第一的候选超预算也保留；预算内按顺序选，放不下就跳过并继续看更短的；label 和长度、位置的先后（label 顺序同时对照 config.js 的 LABEL_IDS）；按批分组、两批互不影响；没有 batch 的合成一组；ratio 非法时按 0.2；没有 spans、结果为空、可跳过段落、畸形 span；保留的 spans 保持原来的顺序；不修改输入；measureSpans；文件里没有 import 和 export；DEFAULT_RATIO 与 DEFAULT_SETTINGS.markRatio 一致。
- line-style：三套方案都有 top；level 3 时 typeStyle 用 top 的颜色，线型和线宽不变；level 不是 3 时与不传一样。
- validate、analyzer、prompt：按新格式更新并加新用例（top、minor、两者都有、越界、只在 top 里没有类型、旧格式；batch 的分配；keySentences 的 level；summarizeResults 的 byLevel；PROMPT_VERSION 为 5）。
- manifest：content_scripts 的顺序含 mark-select.js 且在 content.js 之前；侧边栏页面在 module 脚本之前加载 line-style.js 和 mark-select.js。
- 侧边栏和内容脚本没有单测（依赖 DOM 和 chrome API），开发时用假 DOM、假 chrome 做过冒烟：比例变化后重画、data-ratio、3 级用紫色、非法比例按 0.2；侧边栏的卡片、图例、调试统计、设置下拉框和立即保存。

### 15.9 已知局限和要在浏览器里验证的点

- 重点句的紫色在白、米黄、护眼绿、夜间等阅读背景上的对比度，以及和观点的红色能不能分开，没有在浏览器里看过。
- 图例从三项变成四项，更宽，和阅读速度文字放不下同一行的情况会比以前多。
- 模型实际给出的 3 级句子多不多，看调试页的各级候选数量；偏多时 3 级句子会占满预算，把别的句子挤掉。
- 按批选句稳定的前提是一批写入之后不再变。段落 end 因为后来加载了更多页而变长时（syncRanges），这一批的预算分母会稍微变大，选句结果可能略有变化。
- 每批排序第一的候选总是保留，批次很小（一两段）而核心句很长时，这一批的实际占比会明显高于设定值。

### 15.10 README

补上划线比例设置、重点句（3 级）的颜色、选句按批的规则；目录补上 mark-select.js；存储里补上 markRatio 和 result key 的新字段；验证步骤补上：调比例后正文划线立刻变多或变少，调试页的实际占比接近设定值；已知待验证项补上紫色的对比度、3 级句子的数量、图例变宽。

## 16. v0.9：重点句按小节选，侧边栏显示分析进度

v0.19 起从目录跳走不再把离开的那一章当成读完（不再把最后一节当成结束），只有离开前停在章末才这样处理，见第 26 节。下面的原文没有改。

背景：v0.8 让模型在每段的 key 里标 top（3 级）。实际一章里不可跳过的段落有 34 段，3 级句子也正好是 34 句：模型给每段都挑了一句，没有在一节里比较着选。3 级排在选句的最前面，把 20% 的预算全部占满，正文上只剩紫线。

### 16.1 已确认的改法

1. 重点按小节选：一节通常 1 句，最多 2 句，可以出自本节的不同段落，没有明确核心的小节可以不给。每段的要点句由普通划线（2 级）负责，key 里不再有 top。
2. 小节结束、而且小节里的段落都有着落之后，让模型在 sectionTop 里给出 `[{ id, n }]`，id 是句子所在的段落，n 是那一段里的句子编号。
3. 重点句比普通划线晚出现，所以侧边栏加分析进度条（带百分比，请求进行中时有动画）和"本节重点"的状态。

### 16.2 小节划分（新文件 src/lib/sections.js，纯函数）

`sectionsOf(paragraphs, { maxChars })` 把一章的段落按书序划成 `[{ id, heading, ids, closedByHeading }]`：

- 小标题（kind 为 heading）是边界。heading 取前面最近的小标题文字，章首、第一个小标题之前的正文没有，为 null。
- id 是小节第一个正文段落的 id，ids 是这一节所有正文段落的 id。
- 一节里的正文累计字数（`p.text.length`）达到 maxChars（`ANALYZE.sectionMaxChars`，3000）时，在这个段落之后切开，新节沿用同一个小标题。
- closedByHeading 表示这一节是否已经结束：后面出现了小标题，或者因为字数被切开的为 true；这一章最后一节为 false。

`readySections(paragraphs, { results, failures, maxFailures, done, batchIds, chapterEnd, maxChars })` 返回现在可以请模型选重点的小节，必须同时满足：

1. 已经结束：closedByHeading 为 true，或者是最后一节且 chapterEnd 为 true。
2. 每个正文段落都有着落：已有结果，或者在 batchIds 里（这一批正要发送），或者永远不会分析（partialStart，或者失败次数达到 maxFailures）。partialEnd 的段落除非有结果或者在 batchIds 里，不算有着落。
3. 不在 done 里（已经处理过的小节 id）。
4. 至少有一个段落不是"永远不会分析"的。

补充轮往回加载了前面的段落之后，按字数切开的位置可能会移动，新切出的小节可能和已处理的小节重叠。不特殊处理，最坏的结果是重叠的部分又被选一次重点。

### 16.3 提示词（PROMPT_VERSION 改为 6）

- key 去掉 top：只剩 claim、method、fact 三个类型数组加 minor，重要度只有 2 级（默认）和 1 级（minor）。
- SYSTEM_PROMPT 仍是固定常量。新增 sectionTop 的说明：用户消息里列出了"已经结束的小节"时，为每个列出的小节挑重点句；要把整节的段落放在一起比较着选，不是每段各挑一句；每节通常 1 句、最多 2 句，可以出自本节前面批次发过的段落；优先从已经划线的句子里选；没有明确核心的小节不给；没有列出小节时给空数组。输出示例末尾加 `"sectionTop":[]`，另有一条规则：用户只要求小节重点时，只输出 `{"sectionTop":[...]}`。
- `buildBatchMessage` 增加 sections 参数：不为空时，在段落之后、已解释术语那一行之前加一段"下面这些小节已经结束，请在 sectionTop 里给出每节的重点句："，每节一行，如 `- 「小标题」：p26673 到 p27689`，没有小标题时写（没有小标题）；为空时消息和以前逐字相同。
- `buildSectionTopMessage(sections)` 用于单独请求：同样的名单加一句"请只输出 json：…"。行首不能是 `[p…]`，不能出现"要点清单"，必须有"json"：测试里的 mock 和日志靠这两个标记区分请求类型。

### 16.4 校验和应用

- `toMarks` 不再处理 key.top：模型就算还给了也忽略，重要度只有 1 和 2。
- `validateSectionTop(value, sections)` 返回 `[{ section, id, n }]`：id 必须属于列出的某个小节，n 必须是正整数，重复的 (id, n) 去重，每节最多保留 `LIMITS.sectionTops`（2）条，结构不对时返回空数组。`validateBatch` 的第五个参数是这次请求列出的小节，返回里加 sectionTop。
- session 增加 `sectionTops: { 小节id: { picks: [[段落id, 句子编号]], at } }`，有记录的小节就是处理过了，picks 只记真正标上的句子；`sectionTopFailures: { 小节id: 次数 }`。
- 应用 sectionTop 在本批结果写完之后：找 results 里这一段 marks 中编号相同的一项，把它和对应的 span 都改成 3 级；没有这一项，但段落的单元拿得到、编号在范围内、段落不可跳过，并且段落字数和分析时记下的 chars 相同（文字没变，编号才对得上），就插入一个 `{ n, type: 'claim', level: 3 }` 的 mark 和对应的 span，按编号排序，keyChars 同步增加；都不满足就忽略。之后这次列出的所有小节都记进 sectionTops，即使给的是空数组。返回里整个没有 sectionTop 键时不算结论（多半是模型漏写了），只给列出的小节各记一次失败，下次再列出，失败次数到上限后才按"没有重点"记下。

### 16.5 请求时机

- 每批发送前，用 readySections 算出可以选重点的小节（batchIds 是这一批的正文 id），最多列 `ANALYZE.maxSectionsPerBatch`（4）节，多出的留到下一次。拆半重试时每一半重新计算。chapterEnd 取自 analyzePending 的 includeTrailing：章节切换和生成清单时最后一节也算结束。
- 一轮（runOnce）的所有批次都跑完、没有接口错误，而且还有 ready 的小节没处理时，单独发一次小节重点请求，最多列 4 节。典型情况是章节切换时最后一节因为章节结束才算结束，而这时已经没有待分析的段落（原来没有候选就直接返回，现在也要检查）；另一种是小节里个别段落失败次数用完才算有着落。前提是已经有对话历史。请求追加进 session.messages，和批次一样保证缓存前缀连续。
- 单独请求失败（空内容、被截断、不是合法 json、没有 sectionTop 数组）时，这次列出的小节各记一次 sectionTopFailures，达到 `ANALYZE.maxFailures`（2）次后按"没有重点"记进 sectionTops，不再重试。接口或网络错误和批次一样向上抛，不计失败次数。
- 批次日志：单独请求的 kind 为 section；所有批次和单独请求的日志都带 sections（这次请求列出了几节）和 tops（应用了几句）。
- 选句（mark-select.js）逻辑不变，3 级仍然最先进入预算；现在每节最多 2 句 3 级，不会再占满预算。

### 16.6 侧边栏

- 状态行下方一条 4px 高的进度条加文字。百分比 = 已分析 / (已分析 + 待分析)，已分析是这一章已加载的正文段落里有结果的，待分析是 selectCandidates 选出来的。分析中显示"分析中 62%（58/94 段）"，进度条上有一块高光来回移动；空闲且待分析为 0 显示"本章已加载部分分析完成"，满格；空闲但还有待分析（比如没开自动分析）显示"已分析 62%"，不加动画。节点是静态的，渲染时只改宽度、文字和 active 类，免得动画反复从头开始。
- 进度条下面是"本节重点"，指可见页上第一个正文段落所属的小节，状态由 `sectionTopStatus` 判断：已有记录且至少标出 1 句 -> 已标出 N 句；已有记录但没有句子 -> 本节没有明确的重点句；没有记录、正在请求 -> 分析中…（analyzer 的 `getInflightSections` 给出正在请求的小节）；已结束但还有段落没分析 -> 等待分析 x%；已结束、段落都有着落但还没有请求 -> 等待选取；还没结束 -> 等本节结尾加载（已分析 x%）。侧边栏不知道这一章是否读完，所以最后一节要等章节切换之后才算结束。
- 批次日志的类型列：kind 为 section 时显示"小节重点"；新增一列"小节"，显示每次请求列出了几节、应用了几句。调试页的统计里加已处理的小节数和标出的句数。

### 16.7 已知取舍和要在浏览器里验证的点

- 小节重点在小节结束之后才给出，会改动前面批次已经写好的 spans，那一批的选句（按批分组）可能因此变化。预加载通常领先于阅读位置，被改动的多半是读者还没读到的页。
- chapterEnd 等于 includeTrailing，手动点"生成本章清单"和从目录跳走当前章都会让最后一节被当成结束，只凭已加载的内容选重点，之后记为处理过，不再重选。
- 插入新 span 用的是现在的单元；段落文字在分析之后变过（比如末尾又加载变长）时，模型看到的句子编号可能对到相邻的一句，所以插入前比较段落字数和结果里记下的 chars，不同就不插入（16.4），代价是这一句不画紫线。
- 批次里列出的小节，如果这一批里有段落缺失（下次重试），这一节已经记为处理过，不会再选。缺失很少见，不特殊处理。
- 模型是否真的给出 sectionTop、每节给几句、是否在每节里比较着选，要看调试页里的小节统计和 3 级候选数量（应当远少于段落数）。
- 进度条的动画在浅色和深色界面下是否看得清，没有在浏览器里看过。

## 17. v0.10：侧边栏精简，要点出处改成页码

v0.19 去掉了自动整理，要点页"本章"范围里的"本章整理"和"到目前为止"不再出现，只有手动生成的"本章清单"，见第 26 节。下面的原文没有改。

背景：用户在浏览器里用过之后提的几处调整。侧边栏顶部常驻的内容太多，配色和调试不需要一直置顶；进度条分析完之后没有必要一直占位；要点后面跟着的 p21665 是段落 id（"p"加章内字节偏移），给程序用的，读者看不懂，应当是"第几页第几段"。提示词没有变，PROMPT_VERSION 仍是 6，已有的会话不丢弃。

### 17.1 阅读速度和剩余小时数去掉多余的 ".0"

`formatPace` 里阅读速度（分钟/页）和剩余小时数仍保留 1 位小数，但四舍五入之后是整数时不显示小数点：2.0 显示 2，1.84 显示 1.8，1.96 显示 2，12.0 显示 12。分钟数本来就是整数，不动。不足 1 小时按分钟显示的规则早已实现，不变。实现是 pace-core.js 里的一个内部小函数，没有往 `DraPace` 上多挂导出。

### 17.2 进度条只在需要时出现

进度条在"有请求在途"或者"还有待分析的段落"时显示，否则隐藏：

- 分析中：显示"分析中 62%（58/94 段）"，进度条上有动画。
- 空闲，但还有待分析的段落（比如没开自动分析）：显示"已分析 62%"，不加动画。
- 空闲，待分析为 0：隐藏。原来这时显示"本章已加载部分分析完成"和满格的进度条，这个分支删掉。
- 这一章没有可分析的段落（已分析和待分析都是 0）时同样隐藏。

### 17.3 配色和调试信息挪进设置页

侧边栏顶部保留：书名、章节、状态行、进度条、本节重点、提示、两个按钮、自动分析 / 高亮 / 图例三个复选框、"侧边栏打开时才会分析"。tab 只剩 段落、要点、设置 三个。

设置页分三组：

1. "显示"：划线配色下拉框（选项来自 `LS.SCHEME_IDS`，显示名取方案的 name）和划线比例下拉框。两个都是改动立即保存，不走"保存"按钮，保存后重画正文划线和图例。
2. "接口"：API key、baseUrl、模型、temperature、每批字数上限，以及"保存""测试连接"，逻辑不变（v0.17 起最上面多一个"服务商"下拉框，见第 24 节）。
3. "调试信息"：默认收起的折叠块，展开状态记在 `state.ui.debugOpen`。里面是原来调试 tab 的全部内容（书、usage、统计、导出样本和清除本章缓存按钮、页列表、分段预览、批次日志）。

调试信息的刷新规则：

- 设置页平时在 `renderPanel(false)` 时不重画，免得冲掉正在输入、还没保存的内容；调试信息展开着时，每次渲染只重画折叠块里的容器（debug-box），不动设置页的其他部分，重画前后保持面板的滚动位置。
- 收起时不构建调试内容；展开时立即填一次。设置页因为切 tab 等原因整个重画时，按 `debugOpen` 决定是否展开并填内容。
- 调试里的两个按钮（导出样本、清除本章缓存的两次确认）只刷新调试信息这一块，不再调用 `renderPanel(true)`，否则会重画整个设置页。其他地方（tab 切换、生成清单、要点范围按钮）的 `renderPanel(true)` 不变。
- 顶部提示"分段预览不需要 key"改成指向设置页里的"调试信息"。

### 17.4 要点和段落卡片的出处改成章内页码

出处的格式是 `p5-2`：章内第 5 页，这一页上第 2 段。阅读器没有全书页码（只有"当前阅读至37%"），所以这里是章内页码（v0.14 起改用阅读器的全书页码，见第 21 节）。页面是服务端渲染好的 SVG，页码不随窗口大小变。

数据来源：

- segment.js 的段落对象增加 `firstPageIndex`：段落第一个字所在页的 pageIndex，章内从 0 开始，页数据里没有时为 null；跨页段落取起始页。
- points.js 新增四个纯函数：
  - `paragraphLocations(paragraphs)` 返回 Map(段落 id -> { page, para })。只有正文段落、段首已经加载全（partialStart 为 false）、firstPageIndex 是有限数字的段落才有位置，标题和段首没加载全的段落没有。page = firstPageIndex + 1。para 是在这个段落的起始页上出现的正文段落里，按书序它排第几：从上一页延续下来的段落占这一页的第 1 位（不管它的段首有没有加载全都要计数），这一页新开始的第一个段落是第 2 段，和读者看着这一页从上往下数的结果一致；标题不计数。
  - `formatLocation(loc)` 返回 `p页码-段号`，位置无效时返回空字符串。
  - `pointRef(ids, locOf, startOf)` 返回一个要点后面显示的文字。ids 去重后按起始偏移排序（未知的排在后面，保持原来的先后），取第一个有位置的段落作为"第一次提及"。只有一处提及时是 `p5-2`，多处提及时是 `p5-2 等 3 处`（3 是去重后的段落数）。没有位置时，多处提及显示 `3 处`，只有一处时什么都不显示。
  - `sortByMentions(points)` 按去重后的 ids 个数从多到少排，个数相同保持原来的先后（稳定排序），返回新数组。
- analyzer 写分析结果时，加上 `page`、`para` 两个字段（来自分析当时的分段，这个段落算不出位置时不写）。结果会持久化，侧边栏重开之后前面的页已经不在内存里，靠这两个字段仍然能显示页码。给内容脚本读的 result key 不带它们。

显示规则：

- 要点页每个列表（本屏、本屏 + 上屏、本章的整理、之后记下的、阅读中记下的全部）都先按提及次数排序再显示。排序是新规则，原来按段落在书里的先后排。
- 每个要点的位置先用当前分段算 `paragraphLocations`（v0.11 起带上分析结果，见 18.6），所在的页已经不在内存里时用对应段落分析结果里的 page、para，都没有就不显示页码。（最初实现是先用结果里存的值，v0.11 改成先用当前分段，因为它能反映分析之后才认出来的小标题。）
- 本屏 + 上屏可能横跨两章，每个要点用它所属那一章的位置和起始偏移算出处（收集要点时就按章算好），两章的页码各自从 1 开始。
- 段落 tab 卡片底部的片段，原来是 `段落id · 片段`，改成有位置时 `p5-2 · 片段`，没有位置时只显示片段。原始段落 id 放进这一行的 title 属性，鼠标悬停可见，调试用。
- 调试信息里出现的段落 id（批次日志等）不改。

### 17.5 已知取舍

- 页码是章内页码，不是全书页码；"本屏 + 上屏"跨章时，两章的页码各自从 1 开始，同一个列表里可能出现两个 p3-1。
- 旧结果没有 page、para，不做迁移，回退到当前分段算；所在的页如果已经不在内存里，那个要点就没有页码（多处提及时仍显示"N 处"）。
- 要点页现在按提及次数排序，不再按书序；"本章整理"里模型整理出来的清单顺序同样被重排。
- 页内第几段取决于段落切分，分段规则本身还没有用真实样本校准，所以段号可能和读者眼里的段落有出入。

## 18. v0.11：模型认出来的小标题

背景：用户的截图里，小标题"决策树"在侧边栏是一张普通的段落卡片（不是标题卡片），chip 是"修饰过渡"和"可跳过"，summary 是"小节标题'决策树'"，跳过理由是"标题，无正文信息"。原因有两层：

1. 分段（segment.js）只按字号认标题，这个小标题和正文字号一样，被当成正文段落（kind 为 text）发给模型。
2. 模型认出它是标题，但 label 只有五种可选，只能标成 filler 加 skippable，正文上整段被盖淡（veil），看起来是灰的。

用户要求小标题不要变灰，标题要能让读者知道这里在讲什么。另外，这种没被认出的标题也不是小节边界，v0.9 的按小节选重点因此不准：本该分成两节的内容被并成一节。

### 18.1 为什么不改分段规则

只凭"短、没有句末标点"判断标题，会把列表条目（比如"第一步 明确目标"）也当成标题。被当成标题的段落不再分析、不再划线，而列表里常有方法句，漏掉的代价比误标大。模型能结合上下文区分标题和列表条目，所以让模型来认：插件照旧把这种段落当正文发过去，模型认出来就标 heading。

### 18.2 label 新增 heading，PROMPT_VERSION 改为 7

- `LABELS` 末尾加 `heading`（名字"小标题"，颜色是中性灰）。`LABEL_IDS` 跟着变，前三个仍是 core、evidence、example。
- SYSTEM_PROMPT 的 label 列表末尾加一项：插件没认出来的小标题会带着 id 当作段落发过来，比如只有"决策树"几个字、或者"为什么要复盘？"这样单独一行的标题；标 heading 时 skippable 填 false，summary 填标题原文，reason 填空字符串，key 里的数组都给空数组；列表里的条目、正文里单独成段的短句不是小标题，按正文判断。原来"标题行以"## "开头，没有 id，只作为上下文，不用输出"那句保留（那是插件认出来的标题，和这里不同）。SYSTEM_PROMPT 仍是固定常量，不拼变量。
- 校验（validate.js）：label 为 heading 时，skippable 强制为 false，reason 置空，marks 置为空数组（模型给的 key 一律忽略），summary 照常校验。
- 提示词变了，PROMPT_VERSION 改为 7，打开过的章节读取时按旧版本丢弃，每章重新分析一次。

### 18.3 小标题当作小节边界

- `sectionsOf(paragraphs, { maxChars, results })`：results 是可选的 `{ 段落id: 结果 }`。kind 为 text 的段落，如果它的结果 label 是 heading，就完全按 kind 为 heading 处理：是小节边界，heading 文字取它的 text，不进任何小节的 ids。不传 results 时行为和以前完全一样。`readySections` 和 `sectionTopStatus` 本来就有 results 选项，现在把它传给 sectionsOf；"每个正文段落都有着落"等判断用的是小节的 ids，所以被当成标题的段落自然不参与。
- 补充轮，或者结果在小节处理过之后才出现（小节名单是批次发出之前列的，和这个小标题同批的段落当时还没有结果）时，小节划分会变，原来的一节被它切成两节，后半节的 id 和已处理的小节对不上。和 16.2 里"按字数切开的位置可能移动"一样不特殊处理，最坏的结果是后半节又被选一次重点。
- `applySectionTops` 里按 id 找段落时不收结果为 heading 的段落：模型把重点句选在标题上时忽略。不排除的话，heading 的 skippable 是 false，applyPick 会往它里面插入一句 3 级划线。
- `summarizeResults` 的正文字数（chars）不算 heading 结果，候选划线占比不被标题稀释；heading 仍计入已分析段数和各类段数，调试信息里的按 label 统计自动多出"小标题 N"。

### 18.4 侧边栏和划线选句

- 段落卡片：结果 label 为 heading 的正文段落，和 kind 为 heading 的段落一样画成标题卡片（class 为 `card heading`，文字是段落文字），不显示 chip、概括、可跳过。"本节重点"调用的 `sectionTopStatus` 已经传了 results，不用改。
- 选句（mark-select.js）：`selectSpans` 按批算预算时，结果 label 为 heading 的段落字数不进分母，也不选句，结果里仍有它的空数组；`measureSpans` 量实际划线占比时同样不把它算进正文总量。mark-select.js 里 `HEADING_LABEL` 是 config.js 里 heading 这个 id 的副本。`LABEL_ORDER` 只列排在前面的三个 label，heading 不在里面，不需要改。
- 正文上不用改：content.js 只对 skippable 为 true 的段落盖淡，heading 的 skippable 已被校验改成 false、marks 为空，所以不变淡、不划线，content.js 里也没有别的地方用到结果的 label。

### 18.5 测试

validate（heading 的 skippable、reason、key 都被清理，和其他 label 混在一批）；prompt（label 列表里有 heading，PROMPT_VERSION 为 7）；sections（认出的小标题切开小节、不在 ids 里、不传 results 时不变、readySections 和 sectionTopStatus 跟着变）；analyzer（sectionTop 选在 heading 段落上时不插入，批次里认出的 heading 让前一节在这一轮结束时单独请求选重点，后面的小节名单用它的文字做小标题，summarizeResults 的字数不算标题）；mark-select（heading 不计入预算分母和实际占比）。

### 18.6 已知取舍和要在浏览器里验证的点

- 插件只按字号认标题，字号和正文一样的小标题要等模型分析之后才被认出来；认出来之前这一段不算小节边界，也会显示成普通段落卡片。
- 页内第几段：`paragraphLocations` 增加可选参数 results，结果 label 为 heading 的段落和标题一样不计数、没有位置。analyzer 写 page、para 时传入已有结果加上本批的结果，所以同一批里认出的小标题不占段号；小标题在书序上排在它后面的段落之前，通常和它们同批或更早分析。侧边栏优先用当前分段带上结果现算，只有页已经不在内存里时才用存下的值。补充轮（往回加载）里才认出的小标题，它后面已经存下的段号不会更新，这种情况不特殊处理。
- 模型是否会把列表条目、短的单段句子误标成 heading，要看实际章节：误标的段落不再划线，调试信息里的"小标题 N"如果明显偏多就要收紧提示词。
- 侧边栏"本节重点"取可见页上第一个正文段落所属的小节，跳过结果为 heading 的段落（它不属于任何小节，不跳过的话这一行会隐藏）。

## 19. v0.12：切句不再留下读不懂的半句

背景：用户的截图里，段落"对短期交易者来说，止损应该近一些，而长期交易的止损可以宽松很多，这是一条交易规律。"只有"这是一条交易规律。"被划了线，单独看读不懂。原因在 units.js 的切句：这句共 41 字，超过 `SENTENCE.maxChars`（40），在逗号处切成四个分句后从左往右贪心合并，得到"对短期……宽松很多，"（32 字）和"这是一条交易规律。"（9 字）两个编号；9 字不少于 `minChars`（8），保留成单独的编号，模型就只挑了第二个。另一处"随着每股交易风险值的增加，"也是同样的情况：长句被切开，只有前半句被划线。

根本问题是 40 字的上限太低，普通长度的句子也被切开；而且切开之后没有保证每一块自己读得懂。用户已确认按下面的方案改。

### 19.1 新的切句规则

`SENTENCE` 现在是 `{ maxChars: 80, minChars: 8, minClauseChars: 20 }`。`splitUnits` 的规则按顺序执行：

1. 按句末标点切，不变。
2. 字数超过 `maxChars`（现在是 80）的句子，才在逗号、冒号处切成分句再贪心合并。80 字以内的句子保持完整，只有特别长的句子才切。
3. 新增：同一个长句切出来的块之间，字数少于 `minClauseChars`（20）的块并入前一块；第一块太短（没有前一块）时并入后一块。合并之后可以超过 `maxChars`，这是有意的：宁可长一点，也不留读不懂的半句。块的字数刚好等于 20 不合并。
4. 只有空白的单元并入相邻单元，不变。
5. 字数少于 `minChars`（8）的单元并入相邻单元，不变（原来的第 3 步，现在排第 5）。

第 3 步只在同一个长句内部做，不跨句子：一个 12 字的独立句子（不少于 8，少于 20）后面跟一个长句，它照旧只受第 5 步管，不会并进长句；长句第一块太短时也只并入它自己的后一块，不会往前并进上一个句子。`opts` 里没有 `minClauseChars` 时按 0 处理，第 3 步什么都不做，所以显式传 `{ maxChars, minChars }` 的调用行为和以前一样。

截图里的句子现在是 41 字，不超过 80，整句一个编号。

### 19.2 提示词，PROMPT_VERSION 改为 8

- SYSTEM_PROMPT 的 key 说明里加一条：很长的句子会被切成几个编号；每个划线的编号必须单独读得懂，如果一个编号只是半句，离开同一句里的其他编号就读不懂（比如只有"这是一条规律。"），就把同一句的这几个编号一起划，或者都不划；前一个编号以逗号或冒号结尾，说明它和后一个编号是同一句。sectionTop 的说明里加一句：重点句同样要单独读得懂，不要选只有半句的编号。SYSTEM_PROMPT 仍是固定常量，不拼变量。这条规则只靠提示词约束，插件不在校验里强制。
- 切句规则变了，同一段的句子编号也跟着变，旧会话里的编号和新编号对不上（sectionTop 往前面批次的段落里补重点句时会对错句子），所以 PROMPT_VERSION 改为 8，prompt.js 里的注释改成"改动 SYSTEM_PROMPT、段落行格式或切句规则时要加一"。
- 升级之后，打开过的章节读取时按旧版本丢弃（连同结果里的高亮），每章重新分析一次。

### 19.3 测试

- units：默认阈值改成新值；原来按 40 字设计的几条长句测试改成显式传 `{ maxChars: 40, minChars: 8 }`，验证的内容不变；新增截图里的句子在默认阈值下是一个单元、旧阈值下切成 32 字和 9 字而带上 `minClauseChars` 后并回一个单元、第一块太短并入后一块、块刚好 20 字不合并（19 字合并）、短的独立句子不跨句并入长句、没有 `minClauseChars` 时不做这一步；"各单元互不重叠、覆盖全部非空白字"那条同时用默认阈值和会触发半句合并的阈值各跑一遍。
- prompt、analyzer：PROMPT_VERSION 为 8；新规则的文字；旧版本列表里加上 7。

### 19.4 代价和要在浏览器里验证的点

- 句子变长之后，同样的划线比例下划出的句子变少：划线预算按字数算（比例乘正文字数），选句时同等条件下短的句子优先，所以长句更不容易被选中；单个被划的句子本身也更长。用户现在用的比例是 30%。
- 超过 80 字、又几乎没有逗号的长句仍然是一整句（单个分句本身超长时不切）。合并半句之后的单元可能超过 80 字。
- 要验证的点：重新分析一章之后，找一个 41 到 80 字、带逗号的句子，确认它被整句划线，而不是只划后半句；侧边栏段落卡片里的划线句也应当是整句。模型是否都遵守"半句要么一起划要么都不划"要看实际章节，仍出现半句划线时再考虑在选句或校验里补一道处理。

## 20. v0.13：重写可跳过的标准、新增练习题类别

### 20.1 背景

用户在浏览器里（v7 提示词）看到三个现象：

- 练习题的每个选项（如"2.A和B"）被标成可跳过、变灰，题干却没有变灰。
- 上一段写了"为了能看懂后面的内容，我们先对做空的基础知识做一讲解。"，紧接着讲解做空原理的 IBM 例子段落被标成可跳过。
- 练习题后面的评分说明"38～45分相当好，应检查错题……"被当成了要点。

Fable 审核了提示词，根因是 skippable 按 label 判定（filler 通常可跳，example 在论点讲清楚后可跳），这套标准只适用于论述文。练习题没有归属，只能落到 filler；用来讲解概念的例子被当成普通 example，而讲解本身不可跳过。用户已确认按审核结果改写提示词，插件端同步补上保证。

### 20.2 提示词改了什么（prompt.js，R1 到 R14）

SYSTEM_PROMPT 仍是固定常量，不拼变量，保留"json"字样和输出格式示例。

- R1 开头：说明读者会直接跳过标成可跳过的段落，所以只有跳过之后不会少知道什么的段落才能标；"判断时要结合本章前面已经发过的段落"挪到"用户会分批发送"那一行之后。字段顺序改为 summary、label、skippable、reason、key，示例 json 同步：关闭思考模式时让模型先概括再下结论，代码按键名读取，不受影响。
- R2 filler：改成"承上启下、感慨、修辞这类去掉不影响理解的话"，交代后文要用到的背景和前提的段落不算 filler。
- R3 heading 和 exercise：heading 的说明去掉对"插件"的提及；新增 exercise（思考题、测试题、自测题的题干、选项、答案、解析和练习后面的评分说明，选项只有几个字时也标 exercise，作者自问自答的设问、用来讲解的例题不是练习题）；heading 和 exercise 共用一行说明 skippable 填 false、reason 填空、key 四个数组为空。
- R4 skippable：改成"读者不读这一段，不会少知道什么，也不影响看懂后面的内容"才填 true。core、heading、exercise，第一次讲解概念或做法的段落（包括用来讲解它的例子和计算过程，前文说了"下面讲解""举例说明"，后面跟着的讲解和例子都算），以及后文要用到的定义、前提、数据，填 false。repeat 和 filler 可以填 true；evidence 和 example 只有在支撑的论点前文已经讲清楚、这一段只是再补一条时才可以。连在一起的一组条目要一起判断。拿不准填 false。"拿不准填 false"和"一组条目一起判断"两条放在第一行和两张清单之前：放在清单末尾时和"可以填 true"的清单项同一缩进，会被读成可以填 true 的两类（终审指出）。
- R5 reason：说明读者已经从哪一段知道了这些内容，如"p8426 已讲清楚，这里再举一例"。
- R6 key：重要度的说明改成"要点句和次要句"，次要句放进 minor；划线的标准、一段通常一两句宁少勿多、不是每段都要划；新增指代前文的句子（开头是"这""它""因此"）离开前一句读不懂时，和前一句一起划或者不划；长句被切成几个编号时，同一句的编号一起划或都不划，一起划时放进同一类。v0.12 写的半句规则合并进这一块，"段落里没有编号时"那句删掉。示例改成 `{"claim":[2],"method":[],"fact":[4],"minor":[4]}`。
- R7 keyPoints：指书里讲的观点、结论、方法和关键事实；练习题的题目、答案和评分说明，怎么用这本书、怎么做练习的说明，前面批次已经给过的要点，都不是要点；没有就给空数组，不要凑数。
- R8 sectionTop：说明小节名单每行是一个小节的小标题加这一节全部段落的 id；可跳过的段落、小标题、练习题里不选，整节都是练习题的小节不给。
- R9 输出示例：两段，一段 core，一段可跳过的 repeat（reason 写"重复 p8426 的观点"），summary 在 label 之前。
- R10 清单：写明清单里的要点指本章讲的观点、结论、方法和关键事实，不收练习题和评分说明，最多 8 条。不写"标准和 keyPoints 一样"：keyPoints 的说明里排除"前面批次已经给过的要点"、ids 只能是本批的，生成清单时照搬会让模型只给很少几条。
- R11 到 R14（user 消息模板，不影响 SYSTEM_PROMPT 的缓存前缀）：BATCH_TAIL 写明输出 paragraphs、keyPoints、terms、sectionTop 四项，拿不准一段能不能跳过时 skippable 填 false；SECTIONS_HEAD 说明每行是一个小节的小标题和全部段落 id，小节名单每行改成列出这一节全部段落 id（顿号分隔，如 `- 「小标题」：p26673、p26810、p27689`），不再写首尾两个；SUPPLEMENT_NOTE 补上"它们是读者先读到的内容：不要因为已发送的段落讲过同样的意思，就把它们标成 repeat 或可跳过"；CHECKLIST_MESSAGE 写明最多 8 条、不收练习题和评分说明。

PROMPT_VERSION 保持 8：v0.12 的版本 8 还没有在用户的浏览器里用过，这次的改动和它一起发布（prompt.js 里版本号上方的注释写明了这一点）。打开过的章节读取时按旧版本丢弃，每章重新分析一次，这和 v0.12 的说明相同，不会多出一次。

### 20.3 插件端的保证

提示词只是请求，下面这些由代码保证：

- config.js：LABELS 新增 exercise（练习题，色块 #26a69a），现在是七类。LIMITS 新增 checklistPoints（8）。
- validate.js：label 为 exercise 时和 heading 一样，skippable 强制为 false，reason 置空，marks 为空数组，summary 照常。
- skippable 缺失（或不是布尔值、不是 "true"/"false" 字符串）时一律按 false，不再按 label 给 filler 和 repeat 补 true：误标可跳过的代价（读者直接跳过）比漏标大，和提示词里"拿不准填 false"一致。附带的变化：filler、repeat 缺失 skippable 时，它们的 marks 现在会照常保留。
- 要点排除练习题：validateBatch 增加最后一个可选参数（前面批次里 label 为 exercise 的段落 id），函数内部再并上本批结果里的练习题。模型给的 ids 过滤后不为空时去掉其中的练习题，去掉后为空的整条要点丢弃；过滤后为空（旧格式字符串、id 全不合法）时，原来记到本批第一个段落，现在改成本批第一个有有效结果、不是小标题也不是练习题的段落，没有这样的段落（全是练习题、小标题或校验失败）就丢弃。不挂到小标题上：一批是 [小标题"练习"，练习题……] 时，没有出处的要点多半出自练习题；不挂到校验失败的段落上：它重试时可能被标成练习题，已经合并的要点不会回头清理（终审指出）。没有本批段落（expectedIds 为空）时没有兜底的 id，ids 为空，要点仍然保留（这是原来的行为，实际调用时本批至少有一段）。
- 清单：validateChecklist 增加可选的 exerciseIds，paragraphIds 按已知 id 过滤后不为空时去掉练习题，去掉后为空的整条丢弃；模型本来就没给出有效 id 的条目照旧保留（原来的行为）。最多保留 8 条，丢弃的无效项不占名额，写法参照 validateMerge。
- 划线预算的分母：mark-select.js 不再只排除 heading，改成排除 heading 和 exercise，measureSpans 的正文总量同样。练习题没有划线候选，计入分母会让同批其他段落的划线超出设定比例。summarizeResults 的 chars 同理，练习题仍计入 analyzed 和 byLabel，调试信息里能看到"练习题 N"。
- 不选重点句：applySectionTops 不收 label 为 exercise 的段落（和 heading 一样），模型选在练习题上的重点句一律忽略。段落都已经有结果、而且全是练习题（或 heading）的小节不列给模型，readyFor 直接按"没有重点"记进 sectionTops：免得章末的练习小节为了拿回空数组单独发一次请求，或者占掉批次里列小节的名额（终审指出）。sections.js 不改：练习题是正文段落，仍属于小节，不是小节边界；paragraphLocations 也不改：练习题仍占页内段号。
- 侧边栏：练习题按普通卡片显示（色块"练习题"和概括），不画成标题卡片，也不会有"可跳过"。卡片上的"跳过理由"显示前，把理由里这一章的段落 id 换成页码（points.js 的 reasonWithPages，换成 `p5-2` 这种格式），这一章的段落但没有位置的换成"前文"，不是这一章的 id 原样保留；存储里的原始理由不改。
- temperature 默认值从 0.3 改成 0：分类和挑句子要稳定，不需要多样性。只影响新装或还没保存过设置的情况。

### 20.4 暂不做的事

- 同一个句子被模型标成多类时统一类型并整句选：现在仍按 claim、method、fact 的先后取先处理到的那一类，一起划时放进同一类只靠提示词要求。
- 用代码限制可跳过的理由必须引用前文：reason 里是否真的写了前文的段落 id，现在只靠提示词要求，插件不检查。

### 20.5 要在浏览器里重点验证的点

- 可跳过有没有收得过头：讲解性的段落和例子（比如"我们先对做空的基础知识做一讲解"后面的 IBM 例子）不应当变灰，真正的重复段落仍然变灰。
- 练习题的识别要看两个方向：选项、答案、评分说明应当标成"练习题"，不变灰、不划线；正文里作者自问自答的设问、列表条目不应当被误标成练习题。
- 评分说明（如"38～45分相当好，应检查错题……"）不应当再进"要点"页，也不应当进章节清单。
- 指代前文的短句（开头是"这""它""因此"）：应当和前一句一起划，或者都不划，不应当只划孤零零的一句。
- 章节中途手动生成清单后继续读：设置页"调试信息"的批次日志里有没有"返回里没有任何有效的段落结果"。
- 小节列出了、但最后应用了 0 句重点的比例：小节名单现在列出全部段落 id，而且要求可跳过的段落、练习题里不选，要看这个比例有没有变高。
- 各级候选里 minor（1 级）的比例：重要度的说明改写了，要看模型给的次要句有没有明显变多或变少。
- 侧边栏卡片上的跳过理由里，段落 id 应当显示成 `p5-2` 这样的页码，没有位置的显示"前文"。

## 21. v0.14：要点出处改用阅读器的全书页码

### 21.1 背景

v0.10 起要点出处显示成 `p5-2`，页码是章内页码（页块 id `<章节id>-<起始偏移>-<页底像素>` 里的页底像素除以页高），和阅读器页脚"212 / 353"里的数字对不上。用户要的是阅读器自己的全书页码，能直接输进页脚的跳页框跳转。

### 21.2 查到的事实

从阅读器的前端代码（Vue 2）查到：

- 阅读器打开书时，从书籍信息接口拿到一张全书页码表（代码里叫静态页码），存在 Reader 组件的 store 上，字段名是 `staticPages`。请求这张表只带书的 token，不带页宽、字号。实测窗口宽度 1272 和 1010 时总页数都是 353。
- 表的每一项是 `{ cid, pageNum, startOffset, endOffset }`：cid 是章节 id（如 `Section19.xhtml`），pageNum 是全书页码，startOffset、endOffset 是章内字节偏移，和页块 id、svg 里 text 的 offset、插件的段落 id（`'p' + 偏移`）是同一套偏移。一章最后一页的 endOffset 可能是 -1。
- 阅读器把一个位置换成页码的规则：先按 cid 过滤出这一章的项（保持表里的顺序），依次看每一项，第一个满足"endOffset 为 -1，或 offset 不大于 endOffset"的，它的 pageNum 就是页码，都不满足返回 -1。跳页是找到 pageNum 等于输入的那一项，跳到它的 startOffset。
- 当前版式下一屏的两栏和表里的页不是一一对应的，页脚上左右两栏可能显示 209、211。插件只按段落起始偏移查表，和版式无关。
- 阅读器不在 iframe 里。插件平常的内容脚本跑在隔离环境，读不到页面元素上的 `__vue__`，所以要加一个跑在页面主环境（manifest 里 `world: "MAIN"`）的脚本。

### 21.3 做法

points.js 的纯函数（单元 1）：

- `normalizeStaticPages(raw)`：只保留合法的项（cid 是非空字符串且不超过 200 字，pageNum 是正整数，startOffset 是非负有限数，endOffset 是有限数且等于 -1 或不小于 startOffset），每项只复制这四个字段，保持顺序；不是数组或超过 20000 项时整张表无效，返回空数组。
- `staticPagesByChapter(pages)`：按 cid 分成 Map，章内保持表里的顺序。
- `staticPageIndex(chapterPages, offset)`：返回 offset 处那个字在这一章的项里的下标，找不到返回 -1。规则是第一个满足"endOffset 为 -1，或 offset 小于 endOffset"的项，和阅读器差一个等号：阅读器查的是当前一屏的结束偏移，那个偏移不属于这一屏（接口返回的上一页 end_offset 等于下一页的 begin_offset），用"不大于"是对的；这里查的是一个字的位置，一页的 endOffset 正好是下一页第一个字，用"不大于"会把恰好从页首开始的段落算到前一页，而页界落在段首很常见（初审改）。
- `staticLocations(chapterPages, paragraphs)`：返回 Map(段落 id -> { page, para })。page 是表里那一项的 pageNum；para 是这一页上第几段：从前面的页延续到这一页的段落占第 1 位，这一页上起始偏移落在本页的段落按起始偏移依次排在后面，和 v0.10 的数法一致。标题不计数也没有位置，段首没加载全的段落计数但自己没有位置，起始偏移不是有限数或查不到页的段落跳过。段首没加载全、起点又落在另一个段落范围里的段落，是那个段落的后半截，不重复计数（侧边栏重开后，前面分析过的段落按结果里的起点补进来，新分段里它在第一个加载的页上的那一截会成为一个独立的半截段落，不去重的话页内序号会多算一位）。
- 出处的悬停说明：新增 `pointFirstLocation`（取和 `pointRef` 同一处的位置）和 `locationHint`（"全书第 212 页的第 2 段，可在阅读器页脚的页码处输入 212 跳转"）。`pointRef` 的结果不变，内部把"去重排序"拆成了可复用的小函数。
- 删掉 `paragraphLocations`（侧边栏和 analyzer 都不再用）。

读页码表（单元 2）：

- 新文件 `src/content/static-pages.js`，classic script，整个包在 IIFE 里，不在全局放任何东西，manifest 里作为第二项内容脚本（`world: "MAIN"`，`run_at: document_idle`，第一项不动）。只读不写：从 `.iget-reader-book`、`.iget-reader-footer-pages` 往上找带 `__vue__` 的元素，再沿 vm、`vm.$parent` 往上最多 10 层，找第一个 `vm.store.staticPages` 是数组的；复制成只含四个字段的对象数组，用 `window.postMessage({ source: 'dra-static-pages', href, pages }, location.origin)` 发出。每 2 秒检查一次，签名（地址、项数、第一项的 cid 和 pageNum、最后一项的 pageNum 和 endOffset）变了才发；找不到表、表是空的时不发。收到 `{ source: 'dra-static-pages-request' }` 时（要求来源是本窗口、origin 相同）有表就立刻重发一次，不看签名。
- `content.js` 监听 window 的 message：只认来源是本窗口、origin 相同、`source` 为 `dra-static-pages`、`pages` 是数组且不超过 20000 项的消息；记下最新的表，和上一份不同时发 `MSG.STATIC_PAGES`（`dra:static-pages`）给侧边栏；`snapshot()` 里带上 `staticPages`（没有时为 null；换了书之后旧书的表不再给出）。`init()` 里先挂监听，再向主环境脚本发一次请求，两个脚本加载的先后不定，这样先加载的一方不会错过。
- `config.js` 的 MSG 同步加 `STATIC_PAGES`。测试里对照两个脚本里的消息名、`content.js` 里 MSG 的副本和项数上限。

侧边栏（单元 3）：

- `state.staticPages = { count, byChapter }`，没有表时为 null，换书时清空。来源有两处：快照里的 `staticPages`，和 `MSG.STATIC_PAGES` 消息（只认当前标签页，先对书再记表）；都先过 `normalizeStaticPages`，整理后一项都不剩就当没有表。快照里没有表时保留已有的，不清空：内容脚本收到表之后会发消息过来，快照的回复可能比那条消息早，不能拿旧的覆盖新的。
- `locatorFor(session, seg)` 按 `session.chapterId` 取这一章的页码表项，没有就所有段落都没有位置。参与计算的段落：当前分段里的正文段落，加上分析结果里有、但已经不在当前分段里的段落（侧边栏重开之后前面的页不在内存里，靠结果里的 start、end 补上）。分段里的小标题不放进去，结果 label 为 heading 的段落不计数。`session.chapterId` 在所有调用处都是这一章的章节 id（`emptySession`、`loadSession` 都按章节 id 建立，存储的 key 也由它生成），所以 `locatorFor`、`refAdder` 没有加章节 id 参数。
- 要点出处和段落卡片片段前的位置照旧用 `formatLocation`，显示 `p212-2`；要点出处加 title（说明第一处位置）；设置页"调试信息"里加一行"页码表：353 页"，没读到时显示"没有读到阅读器的页码表，要点和段落不显示页码"。

analyzer（单元 4）：`processBatch` 不再调用 `paragraphLocations`，结果里不再写 `page`、`para`；旧结果里已有的留着不管，侧边栏不再读。`segment.js` 的 `firstPageIndex` 和 `content.js` 的 `pageIndex` 仍用于分段（`partialStart` 的判断），不动。

### 21.4 风险和取舍

- 依赖阅读器内部的 Vue 实例和 `store.staticPages` 这个字段名。阅读器改版、读不到时不显示页码，其余功能不受影响。
- 页内第几段取决于插件的分段，分段规则还没有校准，可能和肉眼数的差一两段。
- 页面自己的脚本可以伪造页码表消息，只影响侧边栏显示的页码：`content.js` 只认本窗口发来的消息，侧边栏会再校验每一项。
- 表里的页和阅读器当前版式下一屏的两栏不是一一对应的，页脚上左右两栏可能显示 209、211，出处按段落起始偏移查表，对应的是表里的页。
- 旧结果里的 `page`、`para`（章内页码）不再使用，不做迁移，也不清理。
- 页面在同一个标签页里切换到另一本书的瞬间，阅读器的 store 可能还是旧书的表，而地址已经变了；这时旧表会被记在新书名下，等新书的表载入、签名变化后下一次检查（2 秒内）就会被换掉。

### 21.5 要在浏览器里验证的点

- 设置页"调试信息"里的"页码表：N 页"，N 和阅读器页脚的总页数一致。
- 在要点页记下某条要点的出处（如 `p212-2`），在阅读器页脚输入 212 跳转，应当能在那一页找到对应的段落；第几段按页上从上往下数（上一页延续下来的算第 1 段），对照着数。
- 改变窗口宽度、开关侧边栏之后，同一条要点的出处不变。
- 刷新阅读页、关掉再打开侧边栏之后，出处仍然显示（侧边栏重开后靠分析结果里的起止偏移补前面的页）。
- 内容脚本和主环境脚本谁先加载都能读到表：新开阅读页和刷新阅读页各试一次。
- 控制台里没有 `static-pages.js` 的报错；阅读器页面本身没有被改动。

## 22. v0.15：补齐式分析和后文参考

v0.19 改了其中两处：章节切换时只有离开前停在章末才把离开的那一章分析完（22.6、22.7、22.8 里相关的说法按这个理解）；一轮分析进行中已经排上的段落不再算待分析。见第 26 节。下面的原文没有改。

### 22.1 目的

首要目的是内容连贯，其次是少发请求。

以前每次有新页进到页面（`MSG.PAGES`），侧边栏 500ms 后就分析这一章所有没分析的段落。阅读器每翻一屏都会往页面里补新页，所以几乎每翻一屏发一批，每批只有一屏左右。批与批的分界太多，模型判断每批开头和结尾的段落时都缺一边的上下文。

现在改成两点：

- 不再每屏一批。当前屏后面已经分析好的页数降到已加载页数的一半时，才把已加载、没分析的段落一次补齐。批变大，批与批的分界变少。
- 后文参考：每批后面附上紧接着的一段原文（没有段落 id，只供参考，不输出结果），让模型判断每批最后几段时能看到后文。补齐时，本章已加载的最后一页上的段落先不分析（留给下一次），它们正好成为这一批的后文。

对话历史本来就是整章累积的（`session.messages` 只追加），前文不用改。

### 22.2 名词

- 页：页块（DOM 里一个 `div[id]`，id 形如 `Section19.xhtml-2503-1281`），一屏通常 2 页。
- 候选段落：`selectCandidates(session, paragraphs, { includeTrailing: false })` 选出来的段落，也就是还没有结果、失败没到上限、不是半截开头、不是半截结尾的正文段落。
- 留后段落：本章已加载的最后一页上的候选段落，不碰可见页。补齐时不分析，作为后文。
- 待分析的页：有待分析段落（候选段落去掉留后段落）的页。
- ahead：可见页之后已加载的全部页，按书序。

### 22.3 补齐的规则（`src/lib/refill.js`，纯函数）

（v0.20 起这一节的规则换成按余量的屏数和字数判断，留后也要看余量，见 27。下面是 v0.15 的原始设计。）

`refillDecision({ order, visiblePageIds, pendingPageIds, ratio, force })` 返回 `{ analyze, reason, chapters, ahead, covered, contiguous, threshold, screen }`。

- `order`：已加载的页按书序排好（`orderLoadedPages`：先按章的先后，同章内按页 id 里的起始偏移，再按页底像素）。章的先后：两章都在阅读器页码表里时按它们在表里出现的先后，否则退回按章节 id 里的数字（`chapterComparator`）。
- `screen`：可见页里在 `order` 里的数量，至少 1。
- 可见页是空的、或者一页都不在 `order` 里：不知道阅读位置，退回以前的做法，`analyze` 为有没有待分析的页，`reason` 为 `no-position`，其他数字都是 0。
- 参与判断的页是可见页加上 ahead。第一个可见页之前的页（包括上一章预加载的页）不参与，不分析。
- `ahead` 是 ahead 的页数 N；`covered` 是 ahead 里没有待分析段落的页数；`contiguous` 是从 ahead 开头起连续没有待分析段落的页数；`threshold` 是 N 乘 `ANALYZE.refillRatio`（0.5）向下取整。
- `chapters` 是参与判断的页里有待分析段落的页所属的章，按书序、去重。
- 判断的顺序固定：
  1. `chapters` 为空：不分析，`idle`（没有可发的，force 也不触发）。
  2. 可见页里有待分析的页：分析，`visible`，读者马上要看。
  3. `force`：分析，`force`（保存设置、打开自动分析时用）。
  4. `covered` 不大于 `threshold`：分析，`low`，余量不足。
  5. `contiguous` 小于 `screen`：分析，`next-screen`。紧挨着的下一屏里有待分析的页（比如上次失败的段落），不补的话读者翻过去就看到没分析的。
  6. 否则不分析，`wait`。

covered 为什么看总数、不只看连续的一段：留后的那一页在下一次翻页后会变成中间的一个待分析页，如果只看连续的一段，留后会让每翻一屏就触发一次；看总数时，留后不影响触发的间隔。`contiguous < screen` 保证读者翻到的下一屏总是分析好的。

### 22.4 留后和后文参考

留后（`analyzer.js`）：

- `analyzePending(chapterId, paragraphs, { includeTrailing, holdLastPage, visiblePageIds })`。`holdLastPage` 为 true 且 `includeTrailing` 不为 true 时，`runOnce` 选出候选段落之后，用 `heldIds` 算出留后段落（本章已加载的最后一页上、又和可见页没有交集的候选段落），从候选里去掉再分批。可见页上的段落读者马上要看，不留。章节切换和生成清单（`includeTrailing` 为 true）不留后。
- 运行中再次调用时合并进 `rerun`：`paragraphs`、`visiblePageIds` 用最新的，`includeTrailing` 取或，`holdLastPage` 取与（任何一次传了 false 就是 false）。
- 侧边栏的 `holdFor`：紧挨着的下一章还没有加载的页时才留后。下一章已经有页说明这一章的结尾已经加载了，不留。紧挨着的下一章用 `nextChapterOf` 找：有页码表时取表里排在它后面的那一章；没有页码表、或者这一章不在表里时，退回到已加载的章里排在它后面的第一章（初审改：原来看的是"已加载的页里有没有排在后面的章"，跳读时留下的更后面章节的页会让这一章不再留后）。

后文参考（`prompt.js`、`analyzer.js`）：

- `buildBatchMessage` 新增参数 `context`（`[{ kind, text }]`，按书序）。非空时在段落之后、小节名单之前加一段：`CONTEXT_HEAD`（"后文（只供参考，下一次再分析，这一次不要输出）："）一行，之后每行一个，标题写成 `## 标题`，正文直接写文字，没有段落 id，没有花括号编号。为空时消息和以前逐字相同。后文的行不以 `[p` 开头，也不含"要点清单"（测试里的 mock 和日志靠它们区分请求类型）。
- `processBatch` 不是补充轮时，从这一批最后一项后面开始依次取 `text` 或 `heading` 的段落，累计字数（标题也算）到 `ANALYZE.contextChars`（800）为止；放不下的那一段截成剩余字数再加"……"；剩余字数为 0 就停。补充轮不带后文：它们是读者先读到的内容，后面接的是已经分析过的段落。拆半重试时每一半各自按这个规则算，前一半的后文就是后一半的开头。`knownTerms` 仍然只按本批正文算，不含后文。
- 批次日志新增 `contextChars`（后文的字数，不含截断时加的省略号，没有时为 0），失败和截断的日志也带。
- 后文随 user 消息进入对话历史（`session.messages` 存的是发出去的原文），之后每次请求的前缀里都带着前面几批的后文，每批多 800 字以内。

### 22.5 提示词版本 9

- `SYSTEM_PROMPT` 在"判断时要结合本章前面已经发过的段落。"同一行接着写后文参考的说明：批次消息里如果有"后文（只供参考……）"一段，那是紧接在这一批后面、下一次才分析的内容，没有段落 id；只用它判断这一批段落的作用（比如一段话是不是在引出后面的例子），不要给它输出结果，keyPoints 也只写这一批段落里的内容。后文里的段落下一次会带着 id 作为正文发来，那时照常判断，不能因为在后文里见过就标成 repeat 或可跳过（初审加：后文留在对话历史里，不说明的话模型可能把下一批的同一段当成"前文已经说过"）。
- `PROMPT_VERSION` 从 8 改成 9。旧会话读取时丢弃（连同它的高亮结果），打开过的章节重新分析一次，和以前改版本号时一样。

### 22.6 侧边栏的触发和调试信息

- 页数据（`MSG.PAGES`）、位置（`MSG.POSITION`，以前不触发分析）、快照到达时调用 `scheduleRefill()`；保存设置、打开自动分析时调用 `scheduleRefill({ force: true })`。全书共用一个 500ms 的防抖定时器，防抖期间 `force` 合并（任何一次为 true 就是 true）。`canAuto()` 为 false 时不做。
- 定时器到点后 `evaluateRefill`：先用 `refillChapters` 定下要看的章：可见页所在的章，加上排在最后一个可见章后面紧挨着的一章；还不知道阅读位置（没有可见页）时看全部已加载的章；可见页所在的章还没有页数据时不判断，等页数据到了再说。`state.pages` 在换书之前只增不减，跳读时留下的旧页不在读者前面，算进余量会让补齐迟迟不触发，有待分析段落时还会去分析读者没在读的章，所以别的章不看（初审改）。对这些章里的每一章，用 `selectCandidates` 选出候选段落，该留后的章去掉留后段落，把剩下段落所在的页记为待分析的页；换了书（比较书的 key，内容脚本每条消息里的 book 都是新对象）就丢弃；之后调用 `refillDecision`，需要分析时对 `chapters` 里每一章调用 `runAnalyze(ch, false, { holdLastPage, visiblePageIds })`。可见页只取一次，留后、判断、交给 analyzer 用同一份。
- 章节切换时的 `runAnalyze(prev, true)` 和生成清单前的分析不变。`scheduleAnalyze` 和 `state.analyzeTimers` 删除。
- 设置页的"调试信息"在"页码表"那一行后面加一行"后文余量"：当前屏后面已加载几页、已分析几页、降到几页时补齐、一屏几页，后面接上次判断的结果（当前屏有没分析的段落、余量不足补齐、下一屏有没分析的段落、手动触发、余量够等待、没有要分析的、还不知道阅读位置）；还没判断过时显示"还没有判断过补齐"。批次日志的"字"一列在有后文时显示 `120（后文 24）`。

### 22.7 已知限制

- 批的大小受阅读器预加载的页数限制：阅读器在当前屏后面只预加载几页时，一次能补齐的段落也就这么多。
- v0.20 补充：实际用下来，阅读器经常只在当前屏后面加载 1 页，这一页又正好是留后的那一页，被当成已分析，下一屏一半没分析、插件却停在空闲，翻过去才开始分析。见 27。
- 阅读器在当前屏后面只留 2 屏时，50% 的规则仍然差不多每屏一批：ahead 只有 4 页，threshold 是 2，每翻一屏，ahead 里已分析的是原来的下一屏（2 页），新加载的 2 页没分析，已分析的页数不大于 threshold，所以每翻一屏都触发。
- 上一章预加载的页（排在第一个可见页之前）不再自动分析，翻回去出现在屏上才分析；章节切换时仍会把离开的那一章分析完。
- 没有页码表时章的先后按章节 id 里的数字判断，章节 id 里没有数字或编号不按书序时可能判错，影响留后和 ahead 的计算；紧挨着的下一章也只能在已加载的章里找，跳读过的话可能找成更后面的章。
- 只看可见章和紧挨着的下一章：下一章很短（比如只有一页的篇章页）时，再往后那一章的页要等读者进入下一章才算进余量。
- 留后的段落在读者翻到之前一直不分析：本章已加载的最后一页如果一直是最后一页（后面没有再加载新页），读者翻到那一页时它才作为可见页分析。
- 后文参考让每批多带最多 800 字，并且留在对话历史里，每次请求的输入略有增加；批变少之后请求次数减少，总体花费是否下降要看实际数据。

### 22.8 要在浏览器里验证的点

- 打开设置页的"调试信息"，往后连续翻页，"后文余量"那一行的数字随翻页变化，上次判断的结果在"当前屏有没分析的段落""余量不足，补齐""余量够，等待"之间切换。
- 批次日志里的批次比以前少、每批的字数更多，"字"一列带"（后文 N）"。
- 从目录跳到一个没分析过的位置，当前屏应当立即分析（上次判断为"当前屏有没分析的段落"）。
- 批与批的分界处（上一批最后几段、下一批开头）的标注比以前连贯：比如引出例子的段落不再被当成修饰过渡标成可跳过。
- 章节切换时上一章的最后一页仍会分析（不留后）。

## 23. v0.16：阅读速度和剩余时间改按页脚全书页码统计

### 23.1 背景

用户反馈预计读完时间偏少。第 11 节的算法有四个问题：

1. 剩余量用阅读器的"当前阅读至x%"换算：剩余百分比乘以每 1% 有几屏，再乘以每屏分钟数。这个百分比和全书页码对不上，改窗口宽度后会跳（实测 57% 到 59%，页脚页码只走了 3 页，约 0.85%）；"每 1% 有几屏"是整本书历史累计的，换过窗口宽度、开关过侧边栏后不再适用。
2. 开关侧边栏、改窗口大小时阅读器重新分页，页块 id 全变，追踪器当成翻了一屏：正在读的那屏被切成两个短样本，还多记一屏。
3. 速度取中位数。读书的时间分布偏右，总时间应按平均算，中位数偏小。
4. 窗口失去焦点就停止计时。用户会一边看阅读页一边在别的程序里记笔记、或者停下来想一想，这段时间没计入；但切走也可能是在干别的事，不能全算。

### 23.2 进度来源：页脚的全书页码

阅读器页脚的全书页码，如"209 / 353"。双栏时有两个，分别是左右两栏结束处的页码（"209 / 353"、"211 / 353"）。它和第 21 节的页码表是同一套全书页码，不随窗口宽度和字号变化。

位置 pos = { page, total }：page 取页脚上所有页码里最大的，total 取斜杠后面的总页数。

读法（pace.js 的 `readPos`）：先找 `.iget-reader-footer-pages`，没有再找工具栏里的 `.book-pages .page`（页脚存在时只看页脚）。工具栏的页码只在这次页面加载里一直没见过页脚时才用：工具栏显示的是左栏的页码，页脚取的是右栏的，混用的话页脚短暂找不到的那一下会读成往回 2 页、再往前 2 页，记出一个不准的样本；见过页脚之后页脚找不到就当作读不到，这一屏接着计时（初审改）。元素有子元素时每个子元素单独用 `/(\d+)\s*\/\s*(\d+)/g` 匹配所有页码，没有子元素时在它自己的文字里匹配。不能直接对父元素的 textContent 匹配：两个页码是各自独立的子元素，textContent 拼起来可能没有分隔，成了"209 / 353211 / 353"，整段匹配会把 353211 当成总页数，翻一页总页数又变成 353215，追踪器就一直不记样本。没有匹配、数字不是正整数、几个页码的总页数不一致、page 大于 total 时都当作读不到（null）。

### 23.3 追踪器（pace-core.js 重写）

一屏的身份是页脚页码（pos.page、pos.total），不再看页块 id。

- 位置报告来了但 page 和 total 都没变（重新分页、页脚还没更新）：还是同一屏，接着计时，不结算。这同时解决了第 2 个问题和页脚晚于位置更新的问题。
- page 或 total 变了：结算上一屏，advance = 新 page - 上一屏 page。总页数变了、advance 不大于 0（往回翻）、advance 大于 `PACE.maxPageStep`（跳读）、有效时长大于 `PACE.maxSecPerScreen`（中途离开）、有效时长为 0（隐藏期间翻页，没有计到时间）时这一屏不记样本；否则记一个样本 [秒数（保留 1 位小数，不到 0.05 秒记成 0.1，存储里的样本必须是正数）, advance]。快速翻过的屏也记，不再有 3 秒下限。然后从新位置开始计新的一屏。
- pos 为 null 或不合格（页码不是正整数、大于总页数等）：什么都不做，当前这一屏接着计时。
- 样本窗口：新样本放在最后；当最旧的样本去掉之后剩下的页数合计仍然不少于 `PACE.windowPages` 时，去掉最旧的，重复；另外最多保留 `PACE.maxSamples` 个；窗口里至少留一个样本。读入存储数据时用同一个规则。
- `summary()`：`secs`、`pages` 是窗口里秒数、页数的合计，`n` 是样本数。
  - `minPerScreen` = n 不少于 `minSamples` 时 secs / n / 60，否则 null。显示的"分钟/页"里的页仍指一屏，是每个样本秒数的平均值。
  - `remainingHours` = pages 不少于 `minPages` 且当前有位置时 (total - page) x (secs / pages) / 3600，否则 null。剩余量按页脚页码算，所以双栏时每屏前进 2 页，"分钟/页"是剩余时间每页秒数的两倍。
  - `done`：当前位置 page 不小于 total。
- `formatPace(summary)`：文字规则不变；`summary.done` 为 true 时只显示速度那半句，没有速度时"，阅读速度还在统计。"，有速度没剩余时间时"……，剩余时间还在统计。"。
- 存储 `dra:v1:pace:<书key>` 的值是 `{ v: 2, samples: [[秒数, 页数], ...] }`。v 不是 2 的旧格式（`{ samples, screens, pct }`）读出来整个作废，下次保存时覆盖；样本必须是两个有限正数组成的数组，不合格的丢掉。
- 常量（pace-core.js 是权威定义，config.js 里的参考副本同步）：`maxSecPerScreen` 600、`maxAwaySecPerScreen` 300、`maxPageStep` 10、`windowPages` 60、`maxSamples` 300、`minSamples` 3、`minPages` 10。删掉 `minSecPerScreen`、`maxPctStep`、`minPct`。
- 接口：`createPaceTracker({ now, saved })` 返回 `{ view(pos), setHidden(value, at), setAway(value, at), summary(), saved() }`。

### 23.4 计时条件的变化

第 14 节的计时条件是 `active = 页面可见 && 窗口有焦点 && 没有锁屏`。现在窗口焦点不再决定暂停：

- 页面不可见（切到别的标签页、被别的窗口完全挡住或最小化，`document.visibilityState` 是 hidden）、屏幕锁定、电脑休眠：暂停，和以前一样。`isActive()` 变成 `visible && !locked`，决定 `setHidden` 和心跳。
- 窗口失去焦点、但页面仍在屏幕上：照样计时，心跳和休眠检测照常，但这段时间单独累计，每一屏最多算 `PACE.maxAwaySecPerScreen`（300）秒。窗口焦点变化时 pace.js 调用 `tracker.setAway(!focused)`，追踪器刚建好时也用它初始化。
- 追踪器里每一屏分两个累计：专注时长（没有 hidden、没有 away）和离开时长（没有 hidden、但 away）。hidden 优先，hidden 期间两个都不累计。一屏的有效时长 = 专注时长 + min(离开时长, `maxAwaySecPerScreen`)，超过 `maxSecPerScreen` 的判断和样本里的秒数都用有效时长。新的一屏开始时沿用当前的 hidden、away 状态。
- `setAway(value, at)` 和 `setHidden` 平行：`at` 可选，缺省或不是有限数字时用 `now()`；重复设置同一个值没有效果；`at` 早于这一段计时的开始时按开始算（不把已经记过的时间再记一遍）；hidden 期间改变 away 只改状态，不累计。
- 日志：计时状态变化时照旧打"[dra] 计时暂停：页面不可见、屏幕已锁定"/"[dra] 计时恢复"（暂停原因里去掉"窗口失去焦点"）；窗口焦点变化时另打一行"[dra] 窗口失去焦点，每屏最多再计 5 分钟"/"[dra] 窗口恢复焦点"（秒数从 `PACE.maxAwaySecPerScreen` 算）。两者同时变（比如锁屏的同时失去焦点）时先打暂停或恢复的，再打焦点的。
- 背景消息格式不变，background.js 不动，只更新了 attention.js 里关于"据此暂停"的注释。

### 23.5 pace.js 的改动

- `readPos()` 读位置（见 23.2）。位置报告（`onPosition`）、DOM 变动后的 `render`、追踪器刚读回存储时，都用同一个 `syncPos()`：读页脚，和上次交给追踪器的不同（page 或 total 不同，或者一个是 null）才调用 `tracker.view(pos)`、标记 dirty、安排保存；调用前先做休眠检查（它可能结算一屏，休眠的那段要先扣掉）。
- `render()` 里 `syncPos()` 放在找宿主之前：找不到"当前阅读至"只影响显示，不能让统计漏掉页脚晚于位置通知才更新的翻页。
- "当前阅读至"仍然用来找宿主元素（速度文字接在它后面），`PCT_RE` 只留这个用途，不再读百分比。
- 显示文字用 `core.formatPace(tracker.summary())`。

### 23.6 已知限制

- 剩余页数算到全书最后一页，书末的注释、参考文献也算在内，剩余时间会偏多。
- 页脚读不到时（阅读器改版、页脚被收起）不产生新样本，也没有当前位置，不显示剩余时间；存储里已有 3 个以上样本时仍显示速度，否则显示"阅读速度还在统计"。
- 重新分页后页脚页码可能差一两页，会产生一个不准的样本，窗口里的平均会把它摊薄。
- 字号很大时，页脚的一个页码可能跨好几屏，这些屏合并成一个样本："分钟/页"实际是每次页码变化的间隔，一屏超过 600 秒的上限也可能丢掉合理的长停留。
- 不再区分新屏和回看的屏：往回翻之后再往前读已经读过的页，也会按前进记样本，速度会被拉偏一点。
- 一屏的专注时间加上封顶后的离开时间不超过 600 秒就会记样本，所以长时间离开的那一屏会贡献一个约 5 分钟的样本，把平均速度拉慢。
- 页面只是部分被别的窗口遮住时，浏览器仍认为可见，按窗口失去焦点算；完全挡住或最小化才是 hidden，暂停。
- remainingHours 只要求窗口里页数够，不要求样本数够；样本数不够时 `formatPace` 只显示"阅读速度还在统计"，不显示剩余时间。

### 23.7 要在浏览器里验证的点

- 连续往后读十几屏后，进度后面出现预计剩余时间（窗口里不足 10 页时只显示速度）。
- 开关侧边栏、改窗口宽度后，速度不应明显变快；页脚的页码没变时，存储里 `dra:v1:pace:<书key>` 的样本数不应因此增加。
- 双栏（页脚有两个页码）和单栏（一个页码）下都能统计。
- 切到别的程序、阅读页仍在屏幕上：Console 里出现"[dra] 窗口失去焦点，每屏最多再计 5 分钟"，没有"计时暂停"，回来后出现"[dra] 窗口恢复焦点"；这段时间每屏最多算 5 分钟。把阅读页完全挡住或最小化时仍然暂停。
- 锁屏时暂停，解锁后恢复；合盖休眠后醒来，休眠的那段不计。
- 读到最后一页：只显示速度那半句。

## 24. v0.17：接入智谱 GLM

v0.18 在这套服务商框架里加了第三个服务商（通义千问），见第 25 节。

### 24.1 目的

原来只接了 DeepSeek。v0.17 加一个服务商选项：DeepSeek（默认，行为完全不变）或智谱 GLM。两个服务商都是 OpenAI 兼容接口，差别在地址、模型名、思考和 JSON 输出的参数、价格和 usage 字段。

### 24.2 GLM 接口的事实（2026-12 查的官方文档 docs.bigmodel.cn，没有实际调用过）

- 地址：`POST https://open.bigmodel.cn/api/paas/v4/chat/completions`，请求头 `Authorization: Bearer <key>`，格式和 OpenAI 兼容。所以 baseUrl 是 `https://open.bigmodel.cn/api/paas/v4`，chatJson 现有的拼法（baseUrl + `/chat/completions`）直接可用。
- 模型名写小写：`glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.2`、`glm-5.1`、`glm-4.7`、`glm-4.7-flash`。
- thinking：`{"type": "enabled" | "disabled"}`，默认 enabled。
  - glm-5.3、glm-5.3-flash、glm-5.3-flashx、glm-5.4 强制思考，传 disabled 会报错；可以传 `reasoning_effort`，这几个只接受 max、high、low。
  - glm-5.2（和 glm-5.1）可以传 disabled 关掉思考。
  - glm-4.7 强制思考；glm-4.7-flash 文档没写。
- response_format：只有 text 和 json_object，只有 GLM-5.3 系列及以上支持。
- 思考内容在 `choices[0].message.reasoning_content`，正文在 `message.content`。思考的 token 算在 `usage.completion_tokens` 里（`completion_tokens_details.reasoning_tokens`），按输出计费。文档没写 max_tokens 是否包含思考的 token，按包含处理（留足余量）。
- temperature 范围 [0, 1]。
- usage：`prompt_tokens`、`completion_tokens`、`total_tokens`、`prompt_tokens_details.cached_tokens`（命中缓存的输入 token）。上下文缓存是自动的，前缀够长（500 token 以上）才容易命中，和 DeepSeek 一样靠"后一次请求的前缀和前一次逐字相同"。
- finish_reason：stop、length（截断）、sensitive、network_error、model_context_window_exceeded 等。
- 价格（元 / 百万 token，输入未命中 / 缓存命中 / 输出）：glm-5.3-flash 0.8 / 0.23 / 2.8；glm-5.3-flashx 2 / 0.57 / 7；glm-4.7-flash 免费；glm-5.2、glm-5.3、glm-5.4 都是 8 / 2 / 28。

### 24.3 设计

providers.js（纯函数，`test/providers.test.js`）：

- `PROVIDERS`：每个服务商有地址、默认模型、候选模型、货币符号、key 输入框的提示、价格表、默认价格、费用估算前的说明、模型输入框下面的说明。DeepSeek 的候选模型沿用 config.js 的 `MODEL_OPTIONS`，所有模型共用原来的非高峰价（`defaultPrice`）；GLM 按模型列价格，表里没有的模型（如 glm-5.1、glm-4.7）不估算费用。
- `resolveProvider(id)`：不认识的 id 一律是 deepseek。
- `requestOptions(provider, model)` 返回 `{ body, extraMaxTokens, maxTemperature, timeoutMs }`：
  - deepseek：body 是 `thinking: disabled` 加 `response_format: json_object`，没有余量，temperature 上限 2，超时 120 秒。请求体字符串和 v0.16 逐字相同，测试里抄了旧写法逐字对比。
  - glm：先从模型名（转小写、trim）解析版本 `/^glm-(\d+)(?:\.(\d+))?/`，没有小版本当 0。版本 5.3 及以上：body 是 `reasoning_effort: low` 加 `response_format: json_object`（不传 thinking，默认开着），max_tokens 多 8000，超时 180 秒。5.1 到 5.2（含）：body 是 `thinking: disabled`，不传 response_format（不支持 json_object），没有余量，超时 120 秒。其他（glm-4.7、glm-4.7-flash、解析不出版本的）：body 为空，思考和 JSON 都用模型默认，max_tokens 多 8000，超时 180 秒。temperature 上限都是 1。
- `priceOf(provider, model)`：`{ miss, hit, out, currency }`，没有价格时 null。
- `normalizeUsage(raw)`：统一成 DeepSeek 的字段，保留原有字段：`prompt_cache_hit_tokens`（原来有就用，否则取 `prompt_tokens_details.cached_tokens`，都没有为 0）、`prompt_cache_miss_tokens`（原来有就用，否则 `prompt_tokens` 减去命中，不小于 0）、`reasoning_tokens`（`completion_tokens_details.reasoning_tokens`，没有为 0）。raw 不是对象时返回空对象。
- 设置相关的三个纯函数（见下面"设置"）：`normalizeSettings`、`switchProvider`、`settingsFromForm`。

deepseek.js（文件名不改，避免改一堆 import）：

- `chatJson` 多一个 `provider` 参数（默认 deepseek）。请求体是 `{ model, messages, ...body, max_tokens: maxTokens + extraMaxTokens, temperature（超过上限截到上限）, stream: false }`；没有传 maxTokens 或 temperature 时保持原样，不补值。`timeoutMs` 不传时用 `requestOptions` 的默认值。返回的 usage 经过 `normalizeUsage`，返回值多 `reasoningTokens`。
- 思考内容（`reasoning_content`）不取：不进对话历史，不参与解析。对话历史里只存 `message.content`，和以前一样。
- `testConnection` 把 `settings.provider` 传给 chatJson；思考模型的 max_tokens 余量自动加上（20 个 token 不够思考用），超时从 30 秒放宽到 60 秒。

validate.js 的 `parseModelJson`：不支持 JSON 输出模式的模型（glm-5.2、glm-4.7-flash）可能把 json 包在代码块里，或者前后带一句说明。解析顺序：trim 后直接解析；失败时如果整段是一个代码块（以三个反引号开头、结尾，第一行可以带语言名），取中间的内容再解析；还失败就取第一个 `{` 到最后一个 `}` 之间的内容再解析；都失败返回 `invalid_json`。空内容仍然返回 `empty`，代码块里是空的算 `invalid_json`。DeepSeek 返回的是纯 json，第一步就成功，行为不变。

analyzer.js：`usageOf` 的命中数改成 `prompt_cache_hit_tokens ?? prompt_tokens_details?.cached_tokens ?? 0`（chatJson 已经统一过，这里再兼容一次，防止 mock 或旧数据）；思考 token 大于 0 时返回值多一个 `reasoning`，只写进批次日志（重试时两次请求相加），不进本章累计 usage（输出的费用已经包含在 `completion` 里）。没有思考时日志里没有这个字段，原有格式不变。

设置：

- `DEFAULT_SETTINGS` 加 `provider: 'deepseek'` 和 `profiles: {}`。`apiKey`、`baseUrl`、`model` 仍然是当前服务商的值（`client()`、`hasKey()` 读法不变）；`profiles` 存每个服务商各自的 `{ apiKey, baseUrl, model }`，切换服务商时不丢另一个的 key。config.js 里只写字面值，因为 providers.js 引用 config.js，不能反过来引用。
- `normalizeSettings(stored, defaults)`：读出设置后整理（`loadSettings` 和 `storage.onChanged` 都用）。provider 不认识时按 deepseek；`profiles` 不是对象时当空，里面不认识的服务商和结构不对的项丢掉；当前服务商的 profiles 项由顶层的 `apiKey`、`baseUrl`、`model` 生成（以顶层为准），所以 v0.16 及以前的设置升级后，原来的 DeepSeek key、地址、模型原样成为 deepseek 的 profile。存储里缺地址或模型时用当前服务商的默认值，不会把 GLM 的 key 配上 DeepSeek 的地址。每次返回新对象，不改默认设置里共用的 `profiles`。
- 设置页"接口"组最上面加"服务商"下拉框。切换时（`switchProvider`）把表单里当前的 key、baseUrl、模型记进设置页里暂存的 profiles（只改内存，不保存），表单换成新服务商的 profile，没有时用默认地址、默认模型和空 key；同时原地更新 key 输入框的提示、模型输入框的候选列表、GLM 的模型说明（选 DeepSeek 时不显示）和 temperature 输入框的上限（GLM 是 1，表单里超过上限的值一起截到上限）。不点保存直接切回来，看到的是切走前表单里的值。点"保存"时（`settingsFromForm`）一起保存 provider、apiKey、baseUrl、model、profiles（当前服务商那一项和表单一致）；baseUrl、模型留空时用所选服务商的默认值；temperature 小于 0 或不是数字时用默认值，超过上限时截到上限。"测试连接"用同一份表单值，测的是表单里选的服务商。
- 调试信息里的费用估算用 `priceOf(provider, model)`：DeepSeek 的文字不变（"按非高峰价估算约 $…"），GLM 写"按官方价估算约 ¥…"，没有价格的模型不显示这半句。批次日志的"输出"一列在思考 token 大于 0 时显示"1234（思考 800）"。
- manifest.json 的 host_permissions 加 `https://open.bigmodel.cn/*`；`test/manifest.test.js` 检查每个服务商的 baseUrl 都被 host_permissions 覆盖。

### 24.4 已知限制

- glm-5.3 系列强制思考，每批比 DeepSeek 慢、输出 token 多；思考的 token 按输出计费。插件把思考强度设为最低档（`reasoning_effort: low`），max_tokens 多留 8000。
- 思考模型的单次请求超时是 180 秒（DeepSeek 是 120 秒）。超时本身不重试，内容为空时会再请求一次，所以一批最长约 6 分钟；侧边栏和 analyzer 里没有按时间过期的锁，这段时间里这一章的分析一直算在进行中，不会重复发请求。
- GLM 的缓存命中价比 DeepSeek 贵很多（glm-5.3-flash 0.23 元 / 百万，DeepSeek 约 0.02 元 / 百万），而每次请求都带着整章的对话历史，这部分输入在 GLM 上的花费明显更高。
- glm-4.7-flash 的思考和 JSON 支持文档没写，按"用模型默认、靠提示词要求 json、解析时容忍代码块"处理。glm-5.2 不支持 json_object，同样靠提示词和宽松解析。
- 只在单测里 mock 过，没有实际调用过 GLM 接口：请求参数是按 2026-12 查的文档写的，第一次连真实接口时要看测试连接和批次日志。
- `finish_reason` 为 `sensitive`（内容被拦截）等情况，content 通常是空的，按"内容为空"处理：重试一次，仍为空则这一批记失败。
- 本章累计 usage 里如果换过服务商，费用估算全部按现在的服务商和模型的价格算，是粗略值。切换服务商时同一章的对话历史照旧沿用，只是第一次请求不会命中新服务商的缓存。
- temperature 是各服务商共用的一个设置；切到 GLM 时超过 1 的值会被截到 1（表单里也一起截），切回 DeepSeek 不会恢复。
- 设置页没有保存的"服务商"切换，在设置页被重画（比如从别的 tab 切回来）时会丢掉，和别的输入框一样。

### 24.5 要在浏览器里验证的点

- 在 DeepSeek 下填好 key 保存，再切到智谱 GLM：key、baseUrl、模型变成空 key、智谱地址、`glm-5.3-flash`，模型下面出现思考说明，temperature 上限变 1；切回 DeepSeek，原来的 key、地址、模型还在。
- 智谱的"测试连接"成功（思考模型要几秒到十几秒）；失败时错误信息里有状态码和接口返回的说明。
- 保存后往后翻页：批次日志里第二批起"命中"大于 0，"输出"一列带"（思考 N）"，费用按"官方价""¥"估算；glm-5.1 这类表里没有的模型不显示费用。
- glm-5.2、glm-4.7-flash 下模型返回的 json 能被解析（带代码块或前后说明时也行），没有大量"JSON 解析失败"的批次。
- 老用户升级后（设置里只有 apiKey、baseUrl、model）打开设置页，服务商是 DeepSeek，原来的 key、地址、模型不变，不需要重新填。

## 25. v0.18：接入通义千问（阿里云百炼）

### 25.1 目的

v0.17 做了服务商框架（providers.js、设置页的服务商下拉框、manifest 测试检查 baseUrl 被 host_permissions 覆盖）。v0.18 在这个框架里加第三个服务商：通义千问，走阿里云百炼的 OpenAI 兼容接口。框架本身不动，DeepSeek 和 GLM 的请求体和测试断言都不变。

### 25.2 百炼接口的事实（2026-12 查的官方文档 help.aliyun.com/zh/model-studio，没有实际调用过）

- 地址：OpenAI 兼容，`POST <baseUrl>/chat/completions`，请求头 `Authorization: Bearer <key>`。北京地域推荐的地址是 `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（WorkspaceId 在控制台"业务空间详情"里看）；旧地址 `https://dashscope.aliyuncs.com/compatible-mode/v1` 仍可用，不需要 WorkspaceId。API key 按地域区分，北京的 key 调别的地域会 401。
- 思考：混合模型用请求体顶层的 `enable_thinking`（布尔）开关。qwen-flash、qwen-plus 默认关；qwen3.x、qwen4-max 默认开，都可以用 `enable_thinking: false` 关掉。
- JSON：`response_format: { type: 'json_object' }` 支持；system 或 user 消息里必须出现 "JSON" 字样（不区分大小写，我们的提示词里有 json）。qwen-flash、qwen-plus、qwen-max 只在非思考模式下支持结构化输出，我们本来就关思考。
- temperature 范围 [0, 2)，取不到 2。
- usage：`usage.prompt_tokens_details.cached_tokens` 是命中缓存的输入 token（`normalizeUsage` 已经认这个字段）。隐式缓存自动开启，按前缀匹配，输入至少 1024 token 才可能命中；命中部分一般按输入价的 20% 计，qwen3.8 系列、qwen4-max 另有比例，文档没给具体数。
- finish_reason 截断时是 length。思考内容在 `reasoning_content`（我们关思考，不涉及）。
- 价格（北京地域，元 / 百万 token，输入 0 到 128K 一档）：qwen3.8-flash 输入 0.8、输出 2.7（开通后 90 天内有 100 万 token 免费额度）；qwen-flash 输入 0.15、输出 1.5；qwen3.7-plus 输入 2、输出 8；qwen-plus 输入 0.8、非思考输出 2；qwen-max（只有非思考）输入 2.4、输出 9.6；qwen4-max 输入 10、输出 30。

### 25.3 设计

providers.js（`test/providers.test.js`）：

- `PROVIDERS.qwen`：地址是旧的 `dashscope.aliyuncs.com` 兼容模式地址（不需要业务空间 ID，业务空间地址由用户自己填进 baseUrl）；默认模型 `qwen3.8-flash`；候选模型 qwen3.8-flash、qwen-flash、qwen3.7-plus、qwen-plus、qwen-max、qwen4-max，每个都有价格；货币 ¥；`defaultPrice` 是 null（表里没有的模型不估算费用）；`priceNote` 是"按官方价（输入 128K 以内一档）"。缓存命中价都按输入价的 20% 估算，价格表上方的注释写明了这一点（包括 qwen3.8 系列和 qwen4-max）。
- `requestOptions('qwen', model)`：模型名先 trim、转小写。
  - 以 `qwen` 开头：body 是 `enable_thinking: false` 加 `response_format: json_object`，max_tokens 不加余量，temperature 上限 1.9，超时 120 秒。
  - 其他模型（百炼上也能调 glm、deepseek、kimi 等，空模型名也走这一支）：body 为空，思考和 JSON 输出都用模型默认，靠提示词要求输出 json；max_tokens 多 8000，temperature 上限 1.9，超时 180 秒。不对这些模型传 `enable_thinking: false`，是因为有的模型只能思考，传 false 会请求失败（比如百炼上的 glm-5.3）。
  - temperature 上限取 1.9 而不是 2，因为文档的范围是 [0, 2)。
- 请求体字段顺序沿用 `chatJson` 现有的拼法：model、messages、`...body`、max_tokens、temperature、stream。DeepSeek 和 GLM 的请求体字符串不变。
- `normalizeUsage` 的代码不用改，注释里补上"智谱和百炼"。

manifest.json：host_permissions 加 `https://dashscope.aliyuncs.com/*` 和 `https://*.cn-beijing.maas.aliyuncs.com/*`（业务空间地址）。`test/manifest.test.js` 原有的检查（每个服务商的默认 baseUrl 被覆盖）自动包含 qwen，另外加一条：默认地址和任意业务空间地址都被覆盖，别的地域（cn-shanghai）和别的域名不被覆盖。

设置页：服务商下拉框、key 输入框的提示、模型候选列表、模型说明、temperature 上限本来就按 `PROVIDER_IDS`、`PROVIDERS`、`requestOptions` 生成，加了 qwen 之后不用改代码，只更新了几处写着"两个服务商"的注释。切到通义千问时：baseUrl 是百炼地址，模型是 qwen3.8-flash，key 提示是"百炼的 API key（sk-…）"，模型输入框下面出现说明（qwen 开头的模型关思考、qwen-flash 最便宜、key 按地域区分、业务空间地址怎么填），temperature 上限是 1.9，表单里超过 1.9 的值一起截到 1.9。

测试：providers.test.js 加 qwen 的默认值和价格表（命中价是输入价的 20%）、`requestOptions` 的两支（含大小写、首尾空格、空模型名）以及 qwen 开头的模型名只在 qwen 服务商下才走千问的参数、`priceOf`、`normalizeUsage` 认百炼的 `cached_tokens`、`normalizeSettings`、在三个服务商之间来回切换各自的 key 不丢（`switchProvider`）、`settingsFromForm`（地址和模型留空、temperature 截到 1.9）。chatJson 和 testConnection 的 mock fetch 测试放在 deepseek.test.js（mockFetch、okBody 等辅助函数在那里），检查 URL、请求头和请求体字符串。原有测试里只改了两处：`PROVIDER_IDS` 那条断言加上 `'qwen'`（服务商多了一个，这条必然要改），以及"只有 glm 有模型说明"那条测试的标题（断言不变，标题不再成立）。

### 25.4 已知限制

- 只在单测里 mock 过，没有实际调用过百炼接口：请求参数是按 2026-12 查的文档写的，第一次连真实接口时要看测试连接和批次日志。
- 缓存命中价是按输入价的 20% 估的，qwen3.8 系列和 qwen4-max 的实际比例官方另列，所以这几个模型的命中部分费用可能有出入。
- manifest 的 host_permissions 只覆盖百炼北京地域的两种地址。用业务空间地址要自己把 baseUrl 改成 `https://<业务空间ID>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`；别的地域（新加坡、美国等）的地址要自己在 manifest.json 的 host_permissions 里加域名，key 也要用对应地域的。
- 百炼上的非 qwen 模型按"用模型默认"处理：可能会思考（慢、思考 token 按输出计费），可能不支持 json_object（靠提示词和宽松解析）。max_tokens 会加 8000（默认 6000 变成 14000），超过某个模型允许的上限时接口会报错，这时要换成 qwen 开头的模型。
- 名字以 qwen 开头但只能思考的模型（比如 qwen3 的 thinking 专用型号）也会收到 `enable_thinking: false`；这类模型可能不接受关闭思考而请求失败（没有查证）。候选列表里没有这类模型，手动填写才会遇到。
- 隐式缓存要求输入至少 1024 token；每次请求都带着整章的对话历史，一般够，但一章的第一批和很短的请求不会命中。
- temperature 是各服务商共用的一个设置；切到通义千问时超过 1.9 的值会被截到 1.9（表单里也一起截），切回 DeepSeek 不会恢复。
- 本章累计 usage 里如果换过服务商，费用估算全部按现在的服务商和模型的价格算，是粗略值。

### 25.5 要在浏览器里验证的点

- 在别的服务商下填好 key 保存，再切到通义千问：key、baseUrl、模型变成空 key、百炼地址、`qwen3.8-flash`，模型下面出现说明，temperature 上限变 1.9；切回去，原来的 key、地址、模型还在。
- 通义千问的"测试连接"成功；key 不对时错误信息里有 401 和接口返回的说明；北京的 key 用在别的地域的地址上也是 401。
- 保存后往后翻页：批次日志里第二批起"命中"大于 0，"输出"一列没有"（思考 N）"，费用按"官方价（输入 128K 以内一档）""¥"估算；表里没有的模型（比如 qwen-turbo）不显示费用；没有大量"JSON 解析失败"的批次。
- 换成 qwen-flash、qwen-plus 等其他候选模型，测试连接都成功；填一个百炼上的非 qwen 模型（比如 deepseek-v3）也能连通。
- 业务空间地址：把 baseUrl 改成 `https://<业务空间ID>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`，测试连接成功。

## 26. v0.19：修重新分页的 bug，减少不必要的请求，精简模型输出，去掉自动整理

### 26.1 背景

这一版来自一次对请求内容的审查：看批次日志和实际发给模型的消息，找出重复、没有信息的内容和不必要的请求。用户定的前提是分析效果不能变差，所以每一项要么不碰模型看到的内容和判断的标准，要么只去掉没有信息的空字段。因此下面这些建议没有做：

- 不可跳过的段落不写概括；
- 缩短后文参考；
- 新打开的章推迟分析；
- skippable 为 false 时省略这个字段；
- 概括缩短到 25 字；
- 按输出类型设不同的 max_tokens；
- 小节名单只写首尾两个 id；
- 把清单请求和小节重点请求合并成一次。

审查还发现了一个 bug（重新分页，26.2），以及两处多余的请求（26.3、26.4）。用户另外决定本章要点不需要自动整理（26.5）。一共 6 笔提交，每笔单独跑全部测试，提示词那一笔可以单独回滚。

### 26.2 重新分页后丢掉旧版式的页

问题：改窗口宽度、开关侧边栏、改字号都会让阅读器重新分页，页块 id（`SectionNN.xhtml-起始偏移-页底像素`）全部变掉。侧边栏的 `mergePages` 只按页 id 往 `state.pages` 里加，换书之前不删，于是新旧两套页同时留着；`normalizePages` 只按 id 去重、按 beginOffset 排序，两套页被交错拼接，段落重复、文字错乱，错乱的段落还会被发给模型。

做法：

- segment.js 导出 `pageSpan(page)` 和 `overlappedPages(existing, incoming)`。`pageSpan` 返回 `{ begin, end }`：begin 是页的 beginOffset，end 是页里最后一个字或图片的结束偏移；beginOffset 不是有限数、页里没有内容、或 end 小于 begin 时返回 null。`overlappedPages` 取同一章已有的页和这次新到的页，返回要删掉的已有页 id：id 不在新到的页里，并且范围和某个新到页的范围重叠（半开区间，`a.begin < b.end` 且 `b.begin < a.end`）。算不出范围的页既不删别人也不被删，只比较同一章的页。同一套版式里相邻两页首尾相接、不重叠，所以正常翻页不会误删。
- `mergePages` 按章分组，先删掉 `overlappedPages` 返回的页，再放进新到的页；有新页到的章版本号照旧加一。
- content.js 的 `scan` 里，`sent` 记着已经发过的页块 id。版式改回原样时旧 id 又回到页面上，因为已经发过不会再发，而侧边栏已经把它们删了。现在每次 `scan` 把已经不在页面上的 id 从 `sent` 里去掉，页块离开滑动窗口再出现时会重发一次；侧边栏按 id 覆盖，内容一样，没有副作用。
- 段落 id 是"章节 + 段落起始偏移"，和分页无关，所以已有的分析结果不受影响。

### 26.3 补齐时不重复补跑

问题：`evaluateRefill` 算待分析的页时，把这一轮已经排上、正在请求或还在排队的段落也算进去，于是一轮进行中又判定要分析，`analyzePending` 把它记成 rerun，这一轮结束后马上再跑一轮，只分析这期间新加载的几页，产生一个很小的批次。

做法：

- analyzer 的 flow 里加 `queued`：`runOnce` 确定候选段落（留后过滤之后）时记下全部候选的 id，`runOnce` 和 `analyzePending` 的 finally 里清空。对外加 `getQueued(chapterId)`，写法和 `getInflight` 一样。`flow.inflight` 只是当前这一批的 id，所以不能代替它。
- `evaluateRefill` 算待分析段落时去掉 `getQueued` 里的段落：正在分析的算已覆盖，`refillDecision` 照常判断。
- 没有在一轮结束后自动再调用 `scheduleRefill`：接口一直报错（比如 key 失效）时会变成死循环。下一次翻页或页数据到来时自然会重新判断。

补充（审查后修正上一条）：只去掉 rerun 有副作用。一轮进行中新加载的页，判断时排上的段落算作已覆盖，余量看起来够，就不排下一轮；一轮结束后又不再判断，这些页要等下一次翻页才开始分析，分析慢的时候（智谱一批 15 到 30 秒）更明显。现在 `evaluateRefill` 发起的分析正常结束后再调用一次 `scheduleRefill`，出错结束时不调，判断用 refill.js 的 `recheckAfterRun`。判断规则不变，只有余量不够或下一屏没分析时才会再跑，不会回到每轮结束都补一个小批次。每轮要么写进结果、要么给段落记一次失败（失败两次后不再选），所以不会无限重复请求。

### 26.4 均匀分批

问题：`planBatches` 是贪心切分，段落平均 90 到 110 字时先碰到 30 段的上限，一次补齐 34 段会切成 30 段加 4 段。4 段的小批次也带一份后文参考、单独出一组要点和术语，上下文最少。

做法：对外签名不变。先用原来的贪心算法得到 greedy（`greedyBatches`），只有 0 或 1 批时直接返回；切成 n 批时，用更小的上限再贪心切一次：段数上限 `min(maxParagraphs, ceil(段数 / n))`，字数上限 `min(maxChars, ceil(总字数 / n) + 最长一段的字数)`。结果批数不多于 n 就用它，否则用 greedy。标题跟着后面第一个入选段落走、单段超过上限自己成一批，这些规则都在贪心那一步里，没有变。

为什么字数上限要加最长一段：一批在放下一段会超过上限时关闭，所以按字数关闭的每一批，字数都大于"上限减最长一段"，也就是大于总字数 / n，这样的批最多 n - 1 个，加上最后一批，批数不会超过 n。段数和字数两个上限交替起作用时这个推导不成立，可能多出一批，所以保留 greedy 兜底，保证批数不会比以前多。

### 26.5 跳章只在章末收尾；去掉本章要点的自动整理

这两件事改的是同一块代码（`setPosition` 和整理调度），放在一笔提交里。

跳章收尾：以前只要当前章变了，`setPosition` 就对离开的那一章 `runAnalyze(prev, true)`：把已加载的全部剩余段落（包括可能没加载完的最后一段）分析掉，最后一节当作已结束去选重点。从目录跳走、翻目录浏览时也这样，结果是没读的内容被提前分析，半截段落分析一次就不再重做，没结束的小节也被提前选了重点。现在只有离开前停在章末才收尾：points.js 的纯函数 `leftChapterAtEnd({ chapterId, pagesByChapter, prevVisiblePageIds, visiblePageIds })`，离开的那一章已加载的最后一页（`lastPageOf`）在离开前那一屏或现在这一屏的可见页里时为真（一屏可能同时显示上一章最后一页和下一章第一页）；离开的章没有页数据时为假。手动的"分析"按钮和生成清单前的分析不变。不在章末离开的章，以后回来时补齐式分析照常处理。

去掉自动整理：用户的决定是本章要点不需要自动整理，只保留手动的"生成本章清单"，因为手动清单是用整章对话一次生成的，比每攒 8 条拼一次的自动整理更完整。删掉的有：

- sidepanel.js：`scheduleConsolidate`、`maybeConsolidate`、`consolidateChapter`、`CONSOLIDATE_DEBOUNCE_MS`，以及只给它们用的状态 `prevChapter`、`prevChapterAtEnd`、`pageSeq`、`pageSeqNext`、`consolidateTimer`、`consolidating`、`mergeFailedAt`、`endFailed`；批次日志里 kind 为 `merge` 的"整理"显示。
- points.js：`chapterEnded`、`nextConsolidation`。`latestSummary` 只看 `session.checklist`，返回 `{ points, covered, overview, at }`，不再看 `rolling`。`uncoveredPoints` 保留。
- analyzer.js：`mergePoints` 和它用的 `cleanPoints`；`generateChecklist` 去掉 `chapterEnd` 参数；session 里去掉 `rolling` 字段，清单里去掉 `chapterEnd` 字段。
- prompt.js：`MERGE_PROMPT`、`buildMergeMessage`；validate.js：`validateMerge`；config.js：`ANALYZE.mergeThreshold`、`ANALYZE.checklistMinPoints`、`LIMITS.mergePoints`。

要点页"本章"范围的显示：有清单时标题是"本章清单"（不再区分"本章整理"和"到目前为止"），依次是概要、清单、折叠的"之后记下的（N 条）"、折叠的"阅读中记下的全部（N 条）"；没有清单时标题是"要点"，直接列出这一章读过的全部要点（按提及次数排序），不再放"阅读中记下的全部"折叠块，因为没有清单时这两块内容一样。"本屏""本屏 + 上屏"两个范围不受影响。手动生成清单用 `state.ui.checklistBusy` 同步挡住重复点击，按钮在生成中显示"生成中…"。提示词版本变了，旧会话读取时整个丢弃，所以旧数据里的 `rolling` 和清单的 `chapterEnd` 不会留下。

### 26.6 提示词：输出里不写空字段（PROMPT_VERSION 改为 10）

每段输出约 55 到 74 个 token，其中固定的骨架 39 到 51 个，一个全空的 key 就占 16 到 21 个。只省掉没有信息的字段，模型要做的判断一项不少，判断标准的文字一个字没动，只改格式相关的句子：

- reason：只有 skippable 为 true 时写，为 false 时不写。
- key：只写有编号的类，没有的类不写；一句都不划时不写 key；没有次要句时不写 minor；skippable 为 true 的段落不划，也不写 key。
- heading（小标题）：只写 id 和 label，如 `{"id":"p9001","label":"heading"}`。界面上小标题卡片显示的是原文，用不到 summary。
- exercise（练习题）：写 id、summary、label，不写 skippable、reason、key。练习题卡片会显示 summary，所以保留。
- 其他段落的 summary、label、skippable 每段照样必须写，拿不准时填 false 不变。
- 输出示例改成三段：带 key 的 core、带 reason 的 repeat、一个 heading。keyPoints、terms、sectionTop 三个顶层数组不变（没有时给空数组），`BATCH_TAIL`、小节重点和清单的说明都不变。

validate.js 本来就接受缺 reason、key、summary、skippable 的写法（缺 skippable 按 false，缺 key 时 marks 为空，缺 summary 是空串），所以没有改代码，只加了测试：同一批内容用旧的完整格式和新的省略格式，`validateBatch` 的结果完全相同（只有 heading 的 summary 是空串）；key 只写部分类时 marks 正确。`PROMPT_VERSION` 改为 10，从 v0.18 升级后，打开过的章节会重新分析一次。

### 26.7 已知限制

- 均分的字数上限里加了最长一段的字数，一章里如果有一个特别长的段落，上限被它放大，按它切出来的批数可能比 greedy 多，这时仍用 greedy，不均分（比如一个超长段落加几十个短段落，结果仍是 30、4、1 这样的尾批）。
- 离开一章是否收尾取决于这一章已加载的最后一页在不在离开前或现在的可见页上。阅读器如果只加载到读者正在看的页为止，从中途跳走也会被当成停在章末，那一章已加载的剩余段落会被提前分析（和 v0.18 的行为一样，不会更糟）；反过来读到章末翻进下一章时，如果最后一页没出现在前后两屏的可见页上（比如翻页很快），最后一段要等翻回这一章才分析。
- 没有实际调用过模型，不能保证模型照新格式输出：漏写 skippable 时按不可跳过处理（可跳过的段落会变少），漏写 key 时没有划线候选。划线候选和可跳过的段落是不是变少，要升级后对比（见 26.8）。

### 26.8 要在浏览器里验证的点

1. 重新分页：开着侧边栏改一次窗口宽度，设置页"调试信息"里的"页列表"不应当出现两套交错的页，总字数不应当翻倍；再改回原来的宽度，页数据照常。
2. 输出格式：升级前记下某一章"调试信息"里的可跳过段数、候选划线占比、批次的输出 token；升级后这一章会重新分析一次（提示词版本变了），对比这几项。划线或可跳过明显变少时，回滚提示词那一笔提交（`feat(prompt): 输出里不写空字段，提示词版本改为 10`）；那一笔只动 prompt.js 和对应测试，可以单独回滚（回滚后 PROMPT_VERSION 回到 9，旧会话还会被丢弃一次）。
3. 跳章：从目录跳到别的章，批次日志里不应当出现离开那一章的新批次；正常读到章末、翻进下一章时，上一章的最后一段照常分析，最后一节照常选重点。
4. 本章要点：没有清单时列出读过的要点（标题"要点"）；点"生成本章清单"后显示清单（标题"本章清单"），连点两下按钮只发一次请求。
5. 请求次数：一轮分析进行中继续翻页，这一轮结束后不应当马上又跟一个很小的批次；一次补齐 30 多段时应当分成相近大小的两批。

### 26.9 测试

- segment：`pageSpan` 和 `overlappedPages` 的正常情况和边界（同版式相邻页不删、新旧版式交错重叠时删旧页、id 相同不删、算不出范围的页不参与、另一章不受影响），加一个端到端测试：旧版式几页加新版式几页，删掉旧页之后分段结果和只给新版式时一样。
- analyzer：一轮进行中 `getQueued` 返回这一轮的全部候选（包括还没发的批次），结束后为空，出错中止后也为空；`planBatches` 的 34 段切成 17 加 17、31 段切成 16 加 15、不超过上限时仍是一批、按字数切时各批字数接近、兜底回到 greedy、单段超长自己成一批、标题归属不变，以及一个 `analyzePending` 的整合测试；`generateChecklist` 只写 covered、重新生成时丢掉旧的 chapterEnd、失败时保留原来的清单。
- points：`leftChapterAtEnd` 的各种情况（从最后一页翻进下一章、一屏同时有两章、从中间跳走、离开的章没有页数据），`latestSummary` 只看清单、忽略 rolling 和 chapterEnd。
- prompt、validate：新的提示词措辞，示例 json 能通过 `validateBatch`，新旧格式的校验结果相同，key 只写部分类时 marks 正确。
- 删掉的测试：`chapterEnded`、`nextConsolidation`、`mergePoints`、`MERGE_PROMPT`、`buildMergeMessage`、`validateMerge` 各自的测试（这些函数都删了），原来 `latestSummary` 和 `generateChecklist` 里和 rolling、chapterEnd 有关的断言改成新的行为。
- 侧边栏没有单测（依赖 DOM 和 chrome API），开发时用假 DOM、假 chrome、假 fetch、手动推进的定时器在 node 里跑过真实的 sidepanel.js：重新分页前后卡片数不变；从中间跳走时离开的章没有新请求，从最后一页翻进下一章时仍然收尾；一轮进行中翻页不再在结束后补跑；"要点"和"本章清单"的显示、连点"生成本章清单"只发一次请求。

## 27. v0.20：补齐按余量的屏数和字数判断

### 27.1 背景

用户用 DeepSeek 读书时发现：翻页之后才开始分析，没有提前分析。调试信息里的"后文余量"是"当前屏后面已加载 1 页，已分析 1 页，降到 0 页时补齐（一屏 2 页）"，上次判断是"当前屏有没分析的段落"。

原因有两层：

- 阅读器经常只在当前屏后面加载 1 页。这一页是本章已加载的最后一页，被留作后文（22.4），没有分析；可 v0.15 的规则算待分析的页时先去掉了留后段落，这一页就被算成"已分析"，插件停在空闲。翻过去之后它变成可见页，这时才开始分析。
- 下一屏的另一页阅读器在翻页时才加载，插件拿不到，只能翻过去之后再分析。这一层插件改不了（阅读器的接口返回加密内容，插件只读页面）。

用户的要求：按屏算，提前分析 1 到 2 屏；有的屏只有两张截图、几乎没有字，几秒就翻过去，所以要按屏数和字数一起判断。

同一批里先提交了 26.3 的补充修正：补齐发起的分析正常结束后再判断一次（`recheckAfterRun`）。

### 27.2 规则（`src/lib/refill.js` 的 `refillDecision`，纯函数）

名词：

- 没分析的段落：还没有结果、失败次数没用完、不是半截开头的正文段落，去掉这一轮已经排上的（`getQueued`，正在分析的按已覆盖算）。分三类记它们所在的页：
  - free：可以发的候选段落（`selectCandidates`，不含半截结尾），去掉留后段落。
  - held：留后段落（只在 `holdFor` 为 true 的章里有）。
  - blocked：半截结尾（`includeTrailing: true` 才选得到的段落），现在发不了，它所在的页同样不算分析好。v0.15 的规则把它和留后段落一样当成已分析，是同一个问题。
- 余量：从 ahead（可见页之后已加载的页）开头起，连续不在这三类里的页，记页数和字数。每页的字数取分段结果的 `diagnostics.pages[].chars`（只数字，图片不算），没有的页按 0 字。
- 目标：`ANALYZE.leadScreens`（2）屏和 `ANALYZE.leadChars`（1000）字，两条都满足才算够。一屏的页数是可见页里在 order 里的数量，2 屏就是这个数的 2 倍。去掉 `ANALYZE.refillRatio`。

留不留后（`hold`）：ahead 里没有留后的页时为 true（不影响）；有的话，假设这一次把 free 都分析掉，没分析的只剩 held 和 blocked，这时的余量仍然够才留，否则这一次连同留后段落一起分析。这时后文变短：`contextAfter` 从这一批最后一段往后取，只剩已加载的最后一段（半截结尾）已经加载的部分。侧边栏发起分析时传 `holdLastPage: d.hold && holdFor(ch)`，和判断时算可发段落用的是同一个规则。

可发的页：free，加上不留后时的 held。`chapters` 是可见页和 ahead 里有可发的页的章。判断顺序：

1. `chapters` 为空：不分析，`idle`。余量不够也是 idle：发不了的只能等后面加载。这一条排在最前面，保证 analyze 为 true 时一定有可发的段落，否则 `recheckAfterRun` 会让侧边栏一轮接一轮地空跑。
2. 可见页里有可发的页：分析，`visible`。
3. `force`：分析，`force`。
4. 余量不够：分析，`short`。
5. 否则不分析，`wait`。

不知道阅读位置（可见页为空或都不在 order 里）时和以前一样：留后照常（`hold` 为 true），order 里有 free 的页就分析，`no-position`，数字都是 0。

`next-screen` 去掉了：下一屏没分析时余量是 0，已经被 `short` 覆盖。`low` 改名为 `short`。

返回 `{ analyze, reason, chapters, hold, holding, screen, ahead, leadPages, leadChars, targetScreens, targetChars }`，`holding` 是 ahead 里有留后的页而且这一次留着，调试信息用。

不会无限请求：每次分析都有可发的段落，每轮要么写进结果、要么给段落记一次失败（失败两次后不再选），接口出错时不再判断。

### 27.3 侧边栏

- `evaluateRefill` 对每一章用两次 `selectCandidates`（`includeTrailing` 为 true 和 false）分出 free、held、blocked 三类页，并收集每页的字数，交给 `refillDecision`。
- 调试信息的"后文余量"改成"当前屏后面已加载 N 页，从当前屏往后连续分析好 M 页（x 屏，y 字），少于 2 屏或 1000 字时补齐（一屏 S 页）"，留后时加"最后一页留作下一批的后文"；判断结果的文字去掉"下一屏有没分析的段落"，"余量不足，补齐"改为"余量不够，补齐"。

### 27.4 代价和已知限制

- 阅读器只在当前屏后面加载一两页时，余量永远到不了 2 屏，每来一页就分析一页，最后一页也不留后：批次变小，这些页分析时后文只剩半截结尾已经加载的部分，比 v0.15 的设计短，接近 v0.15 之前的做法。用户确认过这个取舍：标记要在读到之前出现才有用。阅读器一次加载好几页时，留后和攒批照常。
- 下一屏里阅读器翻页时才加载的那一页，仍然要翻过去之后才分析。
- 分段时本章已加载的最后一段总是标成半截结尾（segment.js 不知道这一章是不是已经加载完），所以它要等后面的页加载出来，或者读到章末翻进下一章、手动生成清单时才分析；它所在的页一直挡住余量。读到章末时余量常常不够，下一章开头已加载的页会马上分析。
- 字数只数字，不看图片的大小，一张大图和一张小图一样都是 0 字。

### 27.5 测试

- refill：屏数和字数两条目标（4 页 1600 字够，3 页不够；屏数够字数不够时补齐；字数表是 Map 或普通对象，缺的页按 0）；一屏 1 页和 3 页时目标页数跟着变；只剩半截结尾时 idle（避免空跑）、半截结尾挡住余量但后面有可发的页时补齐、可见页只有半截结尾不算 visible；用户遇到的情况（ahead 只有 1 页而且是留后的页）不留后、马上分析；阅读器加载得多时照常留后、留后段落跨两页、只剩留后的页且余量够时 idle、留后的页离得近时不留；上一章的页不参与、下一章的页算进余量；位置未知时留后照常；参数是数组、null，目标不是正数时按 0。原来按比例、`next-screen` 的测试按新规则重写。
- `recheckAfterRun`：正常结束才再判断。

## 28. v0.21：按书判断要不要自动分析

### 28.1 背景

用户读小说、漫画、工具书这类书时不需要逐段分析。要求：

- 插件第一次打开一本书时判断一次"适不适合逐段分析"，适合的照常自动分析，不适合的不自动分析。不只是小说，按情况判断。
- 判断结果按书存下来，以后再打开这本书不再判断。
- "自动分析"开关改成按书记住：在某本书里改，只影响这一本书。
- 判断为不适合时，侧边栏顶部显示一行说明和"仍然分析"按钮。
- 手动点"立即分析""生成本章清单"照常工作（那是用户主动要的）。
- 已经分析过的书（比如正在读的那本）不判断，直接按适合处理。
- 拿不准时按适合处理：用户的前提是效果不能比现在差。

分析段落用的提示词（prompt.js）一个字没动，`PROMPT_VERSION` 不变，打开过的章节不会重新分析。一共 4 笔提交：读书籍信息、判断用的纯函数、侧边栏、文档和版本号。

### 28.2 书籍信息从哪来

用户在阅读页的 Console 里跑过只读脚本，确认阅读器 Reader 组件的 store 上有 `bookDetail`（和 `staticPages` 在同一个 store 上，`static-pages.js` 读页码表时已经在用这个 store）：

- `bookDetail.bookAuthor`：作者，例如"【美】纳西姆·尼古拉斯·塔勒布"。
- `bookDetail.classifyName`：得到的分类，例如"心理学"。分类比较粗，《黑天鹅》被分在心理学，只能当参考。
- `bookDetail.bookIntro`：简介，很长，可能带 `**` 这种标记。
- `bookDetail.title`：是空串，书名要从 `document.title` 取（形如"以交易为生II：卖出的艺术（珍藏版） - 得到APP"，要去掉后缀）。
- `authorInfo`、`publishTime` 也有，用不到，不读。

做法：

- `static-pages.js`（跑在页面主环境）新增 `findBookDetail`（查找方式和 `findTable` 一样）、`copyInfo`、`publishInfo`：只取 `title`、`bookAuthor`、`classifyName`、`bookIntro` 四个字段，不是字符串的当空串，去掉首尾空白，简介只取前 500 个字符，四项都为空时不发。用 `{ source: 'dra-book-info', href, info }` 发给内容脚本，签名（地址、书名、作者、分类、简介长度）不变时不重发；收到页码表请求时两样都重发；启动时和每 2 秒检查时也都发。仍然只读不写。
- `content.js` 收到后再整理一遍（普通对象、四个字符串字段、上限 title 200、author 100、category 50、intro 500），和上一份（同一本书）相同就不转发，否则用 `MSG.BOOK_INFO`（`dra:book-info`）发给侧边栏；快照（`MSG.SNAPSHOT`）里多带一个 `bookInfo`，换了书就不再给出，和页码表的处理一样。
- 侧边栏用 `normalizeBookInfo` 再校验一遍，都是空的就当没有。快照里没有书籍信息时保留已有的（内容脚本收到信息后会发消息过来，快照的回复可能比那条消息早）。
- 各字段的字符数上限放在 config.js 的 `BOOK_INFO_LIMITS`，`content.js` 里的 `BOOK_INFO_MAX` 和 `static-pages.js` 里的 `INTRO_MAX` 是副本，测试里有对照；消息名 `dra-book-info`、`dra:book-info` 同样有对照。

读不到书籍信息（阅读器改版、字段改名）时什么也不发，判断时只用书名和正文。

### 28.3 判断规则

提示词 `SUITABILITY_PROMPT`（src/lib/suitability.js，固定文字，不拼变量，里面有小写的 json，通义千问的 JSON 模式要求提示词里有这个词）要点：

- 适合：价值主要在观点、知识和方法的书，比如商业管理、投资理财、心理、自我提升、方法论、科普、社科、思想、教材和专业书、以论证为主的历史书。
- 不适合：价值在阅读过程本身，或者不是从头读到尾的书。小说、散文、诗歌、剧本；漫画、绘本、图册、摄影集这类以图片为主的书；词典、菜谱、手册、题库这类拿来查的工具书；以讲故事为主的传记、回忆录。
- 拿不准时判断为适合。
- 输出 `{"suitable":true,"kind":"书的类型","reason":"一句理由"}`。

发给模型的 user 消息，每项一行，空的项整行不写：书名、作者、得到的分类、简介（去掉 `**`，换行合成空格）、已加载页面的统计（页数、字数、图片数，用来认出漫画、绘本这类以图片为主的书）、约 600 字正文节选。书名用 `cleanTitle` 去掉" - 得到APP"这类后缀；正文取已加载的章里正文字数最多的那一章的开头（`pickSample`）。请求的输出上限 300 个 token，temperature 等其余参数用设置里的。

结果经 `parseModelJson` 解析、`validateSuitability` 校验：必须是普通对象，`suitable` 必须是布尔值，否则当作判断失败。`kind` 截到 12 个字符，`reason` 截到 60 个字符。

侧边栏的 `maybeJudge` 按顺序检查，任何一条不满足就返回，等下一次有变化（页数据、书籍信息、按书记录读出来、设置变化）再进来：

1. 有书、填了 API key，这本书的记录已经读出来、没有手动设置过、没有判断过，全局设置里的自动分析也开着，这本书不在判断中、本次打开期间没有判断失败过。
2. 至少有一章能分段。
3. 没有书籍信息时，等到离这本书第一次出现满 3 秒再判断（书籍信息可能比页数据晚到，等不到就只用书名和正文）。
4. 这本书以前分析过（存储里以这本书的 `sessionKey` 开头的 session 至少有一个带段落结果；只看 key 在不在不够，批次请求失败、只生成过本章清单时分析器也会存下没有段落结果的 session。`chrome.storage.local.getKeys` 不存在时退回看已加载的章里有没有带结果的 session）：记为适合，来源 `existing`，不发请求，也不显示"正在判断"。设置页点了"重新判断"的书、记录里 `retry` 为 `true`（上次判断失败）的书不走这一步。
5. 发判断请求。

判断请求出错（接口错误，包括 `chatJson` 对 429、500、502、503 的两次重试之后仍然失败）或返回不合法时，这个侧边栏打开期间按适合处理，不重试；记录里存 `retry: true`，下次打开侧边栏一定再问模型。不这样做的话，出错期间按适合处理、已经自动分析过的书，下次打开时存储里已经有 session，会被记成"以前分析过"，一次网络错误就让一本小说永远被当成适合。判断期间换了书，结果照样存到被判断的那本书的记录下。判断请求的用量不计入本章累计 usage（它不属于任何一章）。

### 28.4 按书记录的结构和优先级

存储 key：`dra:v1:book:<书key>`（`bookStateKey`），值是 `{ auto, judge, retry }`，整理方式见 `normalizeBookRecord`：

- `auto`：用户在这本书上手动设的自动分析开关，`true`、`false`，没设过是 `null`。
- `judge`：判断结果 `{ suitable, kind, reason, at, source }`，没判断过是 `null`。`source` 是 `model`（模型判断）或 `existing`（这本书以前分析过，没有发请求）。
- `retry`：上一次判断请求失败了、还没有判断结果，只认 `true`；有 `judge` 时总是 `false`。为 `true` 时判断不走"以前分析过"的捷径（见 28.3）。

"清除本章缓存"不清它，它是书的属性，不是某一章的分析结果。

这本书现在要不要自动分析（`bookAuto(record, 全局 autoAnalyze)`），优先级从高到低：

1. `record.auto` 是布尔值（用户手动设过）：用它。
2. 全局 `autoAnalyze` 不是 `true`（旧设置里关掉过）：不自动分析，也不发判断请求。
3. 已经判断过：按 `judge.suitable`。
4. 还没判断：`null`，要先判断。

侧边栏的 `bookAutoState` 在这个基础上加两条：记录还没读出来时是 `null`；结果是 `null` 而这本书判断失败过时按 `true`。`canAuto()` 改成"有书、有 key、`bookAutoState() === true`"，补齐判断和跳章收尾都用它，所以不适合的书不会自动发请求。

全局设置里的 `autoAnalyze` 现在没有界面了，只作为旧设置的默认值：保存过 `false` 的用户，新书不判断也不自动分析，需要在每本书上勾"自动分析"。

### 28.5 侧边栏的行为

- 顶部（本节重点下面）有一个提示条：正在判断时显示"正在判断这本书适不适合逐段分析…"；记录里没有手动设置、判断为不适合时显示"判断为{类型}，不适合逐段分析：{理由}"（类型为空时是"判断为不适合逐段分析的书"）和"仍然分析"按钮；其他情况隐藏。文字和按钮是启动时建好的固定节点，渲染只改文字和显示，不重建，免得正在点的一次点击落空。
- "仍然分析"：记录里存 `auto: true`，马上强制补齐一次。
- "自动分析"复选框：显示当前这本书是否自动分析，改的是这本书的记录（不再改全局设置），勾上时强制补齐一次。记录还没从存储读出来时复选框禁用，免得读出来的旧值盖掉刚改的。没有书时也禁用。
- 手动的"立即分析""生成本章清单"不看这些，照常工作。
- 保存设置、设置变化时重新检查是否要判断：先打开书、后填 API key 的情况，填完 key 就会判断。
- 设置页"调试信息"加两行和一个按钮：
  - "书籍信息"：作者、得到的分类、简介多少字；没读到时写"没有读到阅读器的书籍信息"。
  - "书籍判断"：适合或不适合（类型：理由）、来源（模型判断、以前分析过）、时间；还没判断、正在判断、判断失败（带错误文字）、记录还没读出来也能看出来；最后写自动分析现在按什么来（按判断、手动打开、手动关闭、全局设置关闭）。
  - "重新判断"：把这本书的记录存成 `{ auto: null, judge: null }`，清掉判断失败的记录，再判断一次。这次判断不走"以前分析过"的捷径：已经分析过的书（包括用户点了"仍然分析"之后分析过的书）存储里有 session，走了捷径就永远问不到模型。

### 28.6 已知限制

- 判断只看书名、作者、得到的分类、简介和一小段正文，可能判错。判错了用"仍然分析"或"自动分析"复选框改；判断为适合但其实不需要的书，取消复选框即可。
- 得到的分类比较粗，只作参考，提示词里也这么写。
- 每本书只发一次判断请求（`chatJson` 遇到 429、500、502、503 时内部会重试两次）。出错时这次打开期间按适合处理，下次打开侧边栏再问一次模型（`retry`），一直失败就每次打开问一次。
- 新书第一次自动分析要等判断：没有书籍信息时最多等 3 秒，再加一次请求的时间；会思考的模型每次请求更慢（`max_tokens` 加了思考的余量）。之后同一本书不再等。
- "以前分析过"靠 `chrome.storage.local.getKeys`，需要较新的 Chrome（约 130 起，没有核实）；没有时只看已加载的章里有没有分析结果，没加载的章看不到。
- 书籍信息签名里简介只比长度，简介改了内容但长度不变时不会重发，这种情况几乎不会出现。
- 页面自己的脚本也能伪造书籍信息消息，只会影响这本书的判断，侧边栏和内容脚本都会校验字段类型和长度。
- 没有验证在同一个页面里从一本书切到另一本时，阅读器 store 上的 `bookDetail` 是否同时更新；如果更新晚于地址变化，新书可能先拿到旧书的信息。多数情况下切书会重新加载阅读页，应当不受影响。

### 28.7 测试

- static-pages.test.js：读到 `bookDetail` 时发出的消息和字段（只含四个字段、去掉首尾空白）、简介截到 500 个字符（按字符数）、不是字符串的字段当空串、四项都空时不发、只有页码表或只有书籍信息时各发各的、查找方式和页码表一致、签名不变时不重发和收到请求时重发、读取抛异常、常量副本对照；另外用 node:vm 跑 `content.js`，验证转发（整理、上限、去重、换书后再发、丢掉不合法的和来源不对的消息）和快照里的 `bookInfo`。
- suitability.test.js：提示词（有 json、拿不准时判断为适合、两类书都列全、示例能通过校验）、`cleanTitle`、`pickSample`（选字最多的章、截断、统计合计、非法输入）、`buildSuitabilityMessage`（空项不写、`**` 去掉）、`validateSuitability`、`normalizeBookRecord`（含 `retry`）、`normalizeBookInfo`、`bookAuto` 的优先级、`bookStateKey`。
- 侧边栏没有单测（依赖 DOM 和 chrome API），开发时用假 DOM、假 chrome、假 fetch、手动推进的定时器和时钟在 node 里跑过真实的 `sidepanel.js`（脚本没有提交）：新书判断适合，只发一次判断请求、之后翻页照常分析；判断不适合，顶部出现提示和"仍然分析"，翻页不发分析请求，点"仍然分析"后开始分析，关掉再打开不再判断；存储里已有 session 的书不发判断请求（有 `getKeys` 和没有两种）；判断请求返回 500、缺字段、不是 json、为空、`suitable` 不是布尔值，都不卡住、照常分析；不适合的书上手动"立即分析""生成本章清单"照常工作；取消复选框只影响当前书，换书后新书照常判断，换回来仍然不自动分析；旧设置里全局关闭时新书不判断；设置页"重新判断"绕过"以前分析过"；没有书籍信息时等满 3 秒、书籍信息晚到时马上判断；没填 API key 时不请求、填上之后判断；读不出这本书的记录时按适合处理、不改写存储；判断期间换书，结果存到被判断的那本书下。

### 28.8 要在浏览器里验证的点

1. 打开一本小说或漫画：顶部出现"判断为…，不适合逐段分析"和"仍然分析"，翻页时不自动分析；点"仍然分析"后开始分析；关掉侧边栏再打开，提示不再出现。
2. 打开一本论述类的书（新书）：短暂出现"正在判断…"之后照常分析，没有提示条。
3. 正在读的、已经分析过的书：升级后打开不应当出现"正在判断…"，调试信息里"书籍判断"写"适合，来源：以前分析过"。
4. 设置页展开"调试信息"：看"书籍信息"是否读到了作者、得到的分类、简介字数（没读到说明阅读器的 `bookDetail` 读不到，只用书名和正文判断）；"书籍判断"里的类型和理由是否合理。
5. "自动分析"复选框只影响当前书：在一本书里取消勾选，换另一本新书，新书照常判断和分析；换回来仍然是取消的。
6. "重新判断"：点一下，调试信息里"书籍判断"重新出现判断结果（已分析过的书也会重新问一次模型）。
7. 在不适合的书上手动点"立即分析"，照常分析。

## 29. v0.22：切句时不在成对的括号里切开

### 29.1 背景

用户读一本书时发现，模型选中的划线断在书名中间。出问题的句子的结构是：一句一百多字的长句，里面先有"作者名（英文名）"，接着是带冒号和年份括号的书名号"《书名：副标题（年份）》"，后面紧跟着圆括号里的英文书名，整句以句号结尾。句子超过 `maxChars`（80 字）要在逗号、冒号处再切，第一块恰好停在"《书名："，模型选中这一块，划线就断在书名号中间。

同一类问题还有一种：书名里带问号或句号时（比如"读了《为什么？一个问题》这本书"），按句末标点切句的第 1 步会在书名号里面切开。

### 29.2 原因

- `splitLong`（第 2 步）在逗号、冒号处切分句，只看标点，不看标点在不在括号里。
- `splitSentences`（第 1 步）把书名号里的问号、句号当成句末。

### 29.3 做法（`src/lib/units.js`）

新增成对括号的配对 `guardedIndexes(chars, a, b, kinds, maxChars)`，返回 chars 的下标区间 [a, b) 里受保护的字下标集合，受保护位置上的标点不算切分点。

括号的种类：

- 书名号《》一种，单书名号〈〉一种，圆括号一种（全角（）和半角()算同一种，可以混着配，排版里"（1934—1941)"这样的写法不少见），方头括号【】一种。不同种类不会互相配对。
- 引号（“”‘’「」『』和直引号）不算：引用的话可能很长，需要在里面切；直引号的开和收是同一个字符，也没法区分。
- 判断一个字是不是括号，要求整个 `chars[i].c` 恰好是这一个括号字符。一个 text 节点里有多个码点时当普通字，和现在判断标点的方式一致。

配对规则（栈）：

- 遇到开括号入栈。遇到收尾括号时，从栈顶往下找同种类的开括号：找到了，就把它和它上面没配上的开括号一起弹出，记下这一对；找不到，忽略这个收尾括号。扫完之后栈里剩下的开括号都没配上，不起作用。
- 所以种类交叉的"（《A，B）》"里，（和）配对，《被丢掉，》被忽略，A 和 B 之间的逗号受保护。
- 一对括号里面的字数（用 `lenOf`，去掉首尾空白，按码点计）不超过 `maxChars` 时，括号里面的字都受保护；超过时这一对不保护，照旧切，但里面嵌套的、不超长的括号仍然各自保护。刚好等于 `maxChars` 时保护。
- `maxChars` 用 `splitUnits` 的 opts 里的值，没有新增配置项。

两步的范围不同：

- 第 1 步：在整段上配对，只管书名号和单书名号，受保护位置上的句末标点不算句末（连续省略号和收尾符号归入前一句的逻辑不变）。圆括号和方头括号保持现状：括号里以句号结尾通常是完整的插入句（比如"……定了（没有人反对。）然后……"），在收尾括号后面切开是对的，已有的收尾符号测试也固定了这个行为。书名是一个名词短语，里面的问号、句号不是句末。
- 第 2 步：只在这一个句子 [a, b) 里配对，四种括号都管，受保护位置上的逗号、冒号不算切分点。跨句子的括号（开括号在一个句子里、收尾括号在下一句里，圆括号里的句号在第 1 步照旧切，就会出现这种情况）在这里配不上，不保护，第一句里的逗号照常切。

没配上对的括号、里面超过 `maxChars` 字的括号，行为和以前完全一样。

`PROMPT_VERSION` 从 10 改成 11：切句规则变了，同一段的句子编号也跟着变，旧会话里的编号和新编号对不上（见 prompt.js 顶部的约定），所以旧会话读取时丢弃，打开过的章节会重新分析一次。

对已有行为的影响：只有带成对书名号、括号的句子的切法会变。原来"他读了一遍《这件事情就这样定了。》然后他转身走了出去。"在收尾的》后面切成两个单元，现在整句是一个单元。

### 29.4 测试

- `test/units.test.js` 新增"括号里不切"一节（17 条，含从收尾符号那条测试里挪出来的书名号用例，期望由两个单元改成一个单元）：
  - 按上面结构编出来的长句（用的是编的文字，不是书里的原文），默认阈值下书名和后面的英文括号落在同一个单元里；把括号换成普通字的对照会得到原来的切法，第一块停在"某城日记："。
  - 四种括号里的逗号、冒号不切，括号外面的照常切；半角逗号冒号；圆括号全角开半角收、半角开全角收；书名号开、圆括号收配不上。
  - 嵌套：整体受保护；外层超过 `maxChars`、内层不超过时，只有内层受保护。
  - 种类交叉："（《A，B）》"，以及》前面的逗号不受保护（用来区分"（和）配对"和"《和》配对"）。
  - 只有开括号或只有收尾括号：切分结果和没有括号时一样。
  - 括号里刚好等于、多一个字超过 `maxChars`，括号里首尾有空格时按去掉空白后的字数算。
  - 第 2 步里跨句子的圆括号：第一句里的逗号照常切。
  - 第 1 步：书名号、单书名号里的问号、句号不切；书名号后面的句号照常切；没配上对的书名号、书名号和单书名号互相配不上时照旧切；书名号里刚好 80 字不切、81 字照旧切；圆括号和方头括号里的问号照旧切。
  - 一个 text 节点里有多个码点时不算括号。
  - 各单元按顺序排列、互不重叠、覆盖全部非空白字（带括号和引号的文字，多组阈值）。
  - 这一节的期望都是按规则手算的，另外临时改坏实现做过对照（整段配对、按首个码点判断括号、第 1 步也管圆括号），对应的测试都会失败。
- `test/analyzer.test.js`、`test/prompt.test.js`：版本号断言改成 11；旧会话被丢弃的测试里加上版本号 10。
- 全部测试 725 条变成 742 条。

### 29.5 已知限制

- 引号里面、没配上对的括号里面、超过 80 字的括号里面，仍然会在逗号、冒号处切开，划线仍可能停在这些地方。
- 括号只按字符配对，不看内容。用括号做编号的写法（"1）……"没有开括号，被忽略；"（1）"里面只有一个字，无影响）一般没问题；一个没配上的开括号后面如果恰好有同种类的收尾括号，中间不超过 80 字的部分会被当成括号里面，只是少切几处逗号，不会漏字。
- 没有在浏览器里用真实的书验证，见 `docs/development.md` 的验证步骤 24。

### 29.6 提交

两笔，每笔提交前跑全部测试：

1. `feat(units): 切句时不在成对的括号里切开，提示词版本改为 11`（18be22f）：`units.js`、`config.js` 的注释、`prompt.js` 的版本号、`units.test.js`、`analyzer.test.js`、`prompt.test.js`。切句改动和版本号在同一笔里，回滚时一起回滚。
2. `docs: 补充 v0.22 括号里不切句，版本号改为 0.22.0`：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 30. v0.23：一键复制调试日志，清除缓存挪到设置页

### 30.1 背景

用户反映"体感上翻页之后才请求 AI，然后页面才变化"。现有的调试信息内容很多，但看不出时间先后，没法判断。这一版不修这个问题本身，先做一个工具：侧边栏记下按时间排的事件日志，一键复制成纯文本，用户粘贴给 AI，由 AI 判断"是不是翻页之后才请求"。

另外把"清除本章缓存"从调试信息挪到设置页正文，不用展开调试信息就能用。

提示词没动，`PROMPT_VERSION` 不变，打开过的章节不会重新分析。

### 30.2 日志记什么

日志是侧边栏里的一个环形缓冲（`src/lib/trace.js` 的 `createTraceLog`）：最近 300 条，超过时丢掉最旧的并记下丢了几条，只放在内存里，不写存储。侧边栏打开期间一直记，不管调试信息有没有展开。

每条是 `{ at, type, ...字段 }`，类型和字段：

- flip（翻页）：可见页集合变了、而且不为空时记。seq（翻页编号）、first（打开侧边栏或换书之后的第一个位置，不是读者翻页）、chapters、pageIds、known（算得出来吗）、reason（算不出来的原因：pages 页数据还没到，session 这一章的分析记录还没载入）、ready（可见页上的正文都分析好了吗）、paragraphs、pending、queued、blocked、previousReady（上一次翻页的内容翻页时没分析好、也没等到分析好，为 false）。
- ready（就绪）：翻页时没分析好，之后某次检查发现可见页上没有待分析的段落了。seq、ms（距翻页的毫秒数）、chapters。
- pages（页加载）：收到页消息或合并快照里的页之后，每章一条。chapterId、count（这次到了几页）、added（其中原来没有的）、removed（重新分页时删掉的旧页数）、pageIds、source（message 或 snapshot）。`mergePages` 改成返回 `{ touched, details }`，两处调用同步改了。
- refill（补齐判断）：`evaluateRefill` 每次算出判断之后记。analyze、reason、reasonText、force、chapters、screen、ahead、leadPages、leadChars、targetScreens、targetChars、hold、holding，加上没分析的页分三类的数量 free、held、blocked 和 blocked 的页 id。连续两次内容完全一样时不重复记。可见页所在的章还没有页数据而提前返回时，记 `{ skipped: 'no-pages' }`，同样去重。
- round-start、round-end、request-start、request-end：来自 analyzer 的 `onTrace`（见 30.3）。侧边栏给 request-start 另加 visiblePageCount：这次请求涉及的页里有几页是现在的可见页，直接回答"是不是翻到之后才请求"。
- judge（书籍判断）：phase 为 request（发判断请求）、done（带 suitable 和 kind，不记模型给的理由）、fail（带错误文字）、existing（走"以前分析过"的捷径，不发请求），done 和 fail 带耗时。
- action（操作）：立即分析、生成本章清单、清除本章缓存、仍然分析、勾选或取消自动分析、高亮、图例、重新判断、保存设置、换书（第一次读到书记"读到书"）、拿不到快照。保存设置只写改动了哪些字段，API key 只写"API key 有改动"。
- error（错误）：`runAnalyze` 拿到 `summary.error`，以及生成清单失败。

### 30.3 analyzer 的 onTrace

`createAnalyzer` 新增可选依赖 `onTrace`，一律包在 try/catch 里，回调抛错只在控制台警告，不影响分析。不传时行为和以前一样。

- round-start：`runOnce` 选好候选、算完留后之后。chapterId、candidates（这一轮要发的段落数）、held（留后的段落数）、includeTrailing、holdLastPage、supplement（补充轮的段落数）、batches（这一轮计划的批数，两组加起来）。为了报批数，两组的批次改成先全部算好再依次发送，分批规则没变。
- round-end：`runOnce` 结束时，正常、出错、会话被清除后提前返回都有，字段 chapterId、error。
- request-start：批次、单独的小节重点请求、清单请求每次调用 `callModel` 之前。kind、chapterId、paragraphIds（标题不算）、pageIds（这些段落 pageIds 的并集，按出现顺序去重）、chars、contextChars、supplement、sections。输出被截断拆成两半时每一半各发一次；内容为空时 `callModel` 里的重试算同一次请求。
- request-end：每次写批次日志（`pushLog`）时。kind、chapterId、ms、paragraphs、chars、contextChars、usage、ok、error、sections、tops，加上 results（这次请求实际写进结果的段落数，失败是 0）。results 只给事件用，不写进存储里的批次日志。请求发出后会话被清除、结果被丢弃时没有批次日志，另补一条 ok 为 false 的 request-end，免得时间线上的请求一直没有结束。

### 30.4 就绪怎么判断

"可见页上的段落分析好了没有"由 `visibleProgress` 算（纯函数），输入这一章的段落、`selectCandidates` 在 `includeTrailing` 为 true 和 false 时各一份结果、`analyzer.getQueued` 和可见页：

- paragraphs：可见页上的正文段落数（段落的 pageIds 和可见页有交集就算，标题不算）。
- pending：其中还没分析的（在 includeTrailing 为 true 的候选里）。
- queued：pending 里已经排上或正在请求的。一轮结束前，已经分析好的段落还留在排队集合里，所以只数还没分析的。
- blocked：pending 里是半截结尾、又没排上的，现在发不了（在 includeTrailing 为 true 的候选里、不在 false 的里面）。queued 和 blocked 不重叠。

侧边栏的 `visibleStatus` 在每个可见章上调用它再相加。数据不全时算不出来（known 为 false）：可见页所在的章没有页数据、可见页自己还没到（reason 为 pages），或这一章的分析记录还没从存储载入（reason 为 session，这时顺便触发载入）。分析记录用 `analyzer.peek` 取，不用 `viewSession`，后者没载入时给的是空记录，会让所有段落显得没分析。

翻页时算一次：算得出来而且 pending 为 0，就算翻到时已就绪（ready 为 true）；其余都算没就绪，包括算不出来的。没就绪的记进 `state.flipWatch`，之后每次 `render()`（分析结果写入、页数据到达都会触发，本身有 60ms 防抖）检查一次：现在的可见页还是翻页时的可见页，算得出来，pending 为 0，就记一条 ready。没有没就绪的翻页时不计算。换书、清空日志、再翻页时丢掉。

`flipStats` 按事件统计，翻页和就绪事件按 seq 配对（对应的翻页不在日志里的就绪事件不算）：翻页次数；翻到时已分析好的次数；翻到时没分析好的次数，其中后来分析好的次数和平均、最长秒数、没等到就又翻走了的次数（之后还有别的翻页事件，没有它的就绪事件）、到现在还没分析好的次数（日志里最后的翻页）。first 为 true 的位置不计入。

pending 里包含半截结尾，所以翻到一页、它的最后一段还没加载完时，这次翻页算没就绪，直到后面的页加载进来；时间线上这一行会写"半截结尾暂时发不了 N 段"，能看出来。

### 30.5 隐私

- 日志里只有 id、数量、字数、耗时和错误文字，不放书的正文、提示词和模型输出。判断请求的内容（含书里的文字）不记，判断结果只记 suitable 和 kind，不记理由。
- 复制出来的开头写服务商 id、模型名、temperature、每批字数上限、划线比例，不写 API key 和 baseUrl。保存设置只写改动了哪些字段。
- 整段文字整理好之后，再把见过的所有 API key（包括后来改掉的，设置里每个服务商的）和形如 sk- 开头的串替换成"[已隐藏]"。接口返回的错误文字有时会带上被打码的 key，这是最后一道保险。
- 日志只在内存里，关掉侧边栏就没了；只有点"复制调试日志"才会离开侧边栏，没有任何自动上传。

### 30.6 界面

调试信息（设置页最下面的折叠块）最上面新加"调试日志"：

- 一行说明："已记录 N 条（从 HH:MM:SS 起，最多保留最近 300 条）。先点清空，翻几页，再点复制，粘贴给 AI 检查。"
- 两个按钮"复制调试日志""清空日志"，下面一行结果文字（"已复制 N 条日志，共 X 字"，失败时"复制失败，请在下面的框里全选后手动复制"加原因）。
- 用 `navigator.clipboard.writeText`，不加 manifest 权限。失败时按钮下面出现一个只读文本框，内容是整段日志，并选中全部。文本框只在复制失败后出现，点清空或再次复制成功时去掉。
- 调试信息每次渲染都重建，所以复制结果文字和文本框的内容记在 `state.ui` 里；两个按钮和文本框都只建一次，重建时放回去同一个节点（按钮每次都新建的话，鼠标按下和抬起之间换了节点，这一次点击会落空）；文本框有焦点时调试信息不刷新，免得丢掉选区。
- 按钮和"导出样本"一样只调用 `refreshDebug`，不调用 `renderPanel(true)`，免得冲掉设置页里没保存的输入。

另外：

- 页列表、分段预览、批次日志三个 details 改成默认收起，展开状态记在 `state.ui` 里（`foldBlock` 多了一个 class 参数，传 null 就是不带样式的普通 details）。
- "清除本章缓存"从调试信息挪到设置页，"接口"一节后面新增一节"缓存"：按钮，一行说明"清除当前这一章的分析结果和对话历史，之后会重新分析。"，清除后显示"已清除本章缓存"（只在清除的那一章显示）。仍然点两次确认，第一次变成"再点一次确认清除"，5 秒内再点才清除；没有当前章时按钮禁用。设置页不随渲染整体重画，所以这一节也放在固定节点里，`refreshCache` 随渲染只改按钮的文字和禁用状态、结果文字的显示，和 `refreshDebug` 一起在 `renderPanel(false)` 的设置页分支里调用；`onClear` 里原来调用 `refreshDebug` 的地方改调它。
- 顺带修了两次确认原有的两个问题（用户同意后修）：点第一次时记下书和章（`state.ui.clearArmed` 从 true/false 改成 `{ bookKey, chapterId }`），第二次点时当前书和章必须还是它，翻到别的章后再点算重新点第一次，不会清掉新翻到的那章，按钮文字也随之恢复成"清除本章缓存"；5 秒自动取消的定时器记在 `clearTimer` 里，重新点第一次和确认清除时先清掉旧的，上一次留下的定时器不会提前取消这一次的确认。

### 30.7 测试

- `test/analyzer.test.js` 新增 12 条 onTrace 测试：成功的一批依次收到四种事件且字段正确；标题不算、小节数和重点句数；后文字数、补充轮标记、留后和补充段落的数量；client 抛错时 request-end 的 ok 为 false、round-end 带错误文字；输出截断拆半时每一半各有一次请求；漏了几段时 results 只算写进结果的；单独的小节重点请求；清单请求的 kind 是 checklist（成功和失败）；请求进行中本章缓存被清除；回调抛错时分析照常完成；不传 onTrace 时存储里的结果和以前一样。
- `test/trace.test.js` 新增 23 条：环形缓冲的上限、dropped、clear、起始时间；`visibleProgress` 的各种组合（没有可见页、全分析好、有半截结尾、有排上的、标题不算、跨页的段落）；`flipStats`（翻到时已就绪、后来就绪、没就绪又翻走、到现在没就绪、没有翻页、按 seq 配对、first 不计入、页数据没到）；时间格式（本地时间的构造函数，不随时区变）；`redactSecrets`；`formatTrace` 的结构、间隔、统计句、长列表截断、长文字截短和 key 替换，以及把每种事件（包括只有侧边栏才会产生的）各格式化一次，核对侧边栏、analyzer 的字段名和格式化代码对得上。
- 侧边栏没有单测。开发时用假 DOM、假 chrome、假 fetch、加速的定时器在 node 里跑过真实的 `sidepanel.js`（脚本没有提交）：设置页"缓存"一节的两次确认、5 秒恢复、按钮节点在渲染间保持不变、调试信息里没有清除按钮；翻页、加页、补齐判断、请求的事件按先后记下，复制出来的文字里没有 key；复制失败出现文本框、有焦点时不重建、清空和再次复制成功后去掉；三个明细默认收起、展开后重建仍然展开；没开自动分析时翻页没就绪、之后勾选自动分析、分析好了记下就绪；接口报错时错误文字里的 key 被替换；改 key 和模型后保存，日志只写字段名；重新分页时页加载一行写着删掉了几页。
- 全部测试 742 条变成 777 条。

### 30.8 已知限制和要在浏览器里验证的点

- 日志里的"可见页上已分析好"是按侧边栏内存里的结果算的，结果写入存储、正文上的划线画出来还要再过一点时间，两者不是同一个瞬间；就绪检查跟着渲染（60ms 防抖），所以"距翻页 N 秒"有几十毫秒的误差。
- 翻页事件来自内容脚本的位置消息。内容脚本只在可见页集合变化时上报，没有防抖，所以翻页动画中间如果经过别的可见页组合，会各记成一次翻页，统计里的翻页次数偏多；要看实际的位置消息发得多密。
- 半截结尾算没就绪：可见页上的最后一段还没加载完时，这次翻页要等后面的页加载进来才算就绪。正常情况下阅读器会预加载后面的页，所以这种情况多半只出现在已加载内容的最末尾。
- 打开侧边栏之后的第一个位置不是读者翻页，记成"第一个位置"，不计入统计；打开侧边栏时如果阅读位置消息比页数据先到，这一行写"页数据还没到"。"第一个位置"靠"之前的可见页是空的"来判断：内容脚本没有可见页时不上报位置，侧边栏只在重置（换书、换标签页、拿不到快照）时才把可见页清空，所以阅读中间不会误判。
- 复制失败时文本框自动选中全部：Chrome 侧边栏里 `navigator.clipboard.writeText` 在没有焦点或没有用户操作时会失败，从按钮点击触发一般没问题，没有在浏览器里验证。
- 日志最多 300 条，翻得多时最早的会被丢掉，开头会写丢了几条；一次翻页大约产生 5 到 10 条，想看长时间的情况要在丢掉之前复制。

### 30.9 提交

五笔，每笔提交前跑全部测试：

1. `feat(analyzer): 每轮分析和每次请求的开始、结束通知调用方（onTrace）`（f9c8f6f）：`analyzer.js`、`analyzer.test.js`。
2. `feat(trace): 调试日志的记录、翻页就绪统计和整理成文字`（108a536）：`trace.js`、`trace.test.js`。
3. `feat(sidepanel): 清除本章缓存挪到设置页`（c169603）：`sidepanel.js`。和下一笔改的是同一个文件里交错的地方（`debugView`、`onClear`），所以先做这一笔，再做记日志。
4. `feat(sidepanel): 记录调试日志，调试信息里可以一键复制和清空，明细默认收起`（e021ee1）：`sidepanel.js`、`sidepanel.css`。
5. `docs: 补充 v0.23 调试日志和清除缓存的位置，版本号改为 0.23.0`：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 31. v0.24：侧边栏只跟自己所在窗口的当前标签页

### 31.1 背景

用户反映：闲置一段时间，或者去别的 Chrome 窗口用了一段时间，回到开着侧边栏的窗口后，侧边栏显示"未检测到阅读页"，刷新阅读页也没用，只能点插件图标收起侧边栏再打开。用户复制的调试日志里有将近 300 条"拿不到快照：Could not establish connection. Receiving end does not exist."，时间和用户在别的窗口里切换标签页对得上；中间有一次没重开侧边栏就恢复了（翻页编号接着往下数），那次是在原窗口里切了标签页。侧边栏的提示是"请打开得到电子书阅读页"，不是"请刷新阅读页"，说明它绑到的不是得到的页面。

### 31.2 原因

- `refreshTab` 用 `chrome.tabs.query({ active: true, lastFocusedWindow: true })` 找标签页，找的是最后用过的那个窗口里的当前标签页，不是侧边栏所在窗口的。
- `chrome.tabs.onActivated` 对所有窗口都触发。用户在别的窗口里每切一次标签页，侧边栏就重新找一次，绑到别的窗口的页面上，要快照失败。
- 回到原窗口只是窗口焦点变了，不触发 `onActivated`，侧边栏不会重新找。
- 刷新阅读页时，`tabs.onUpdated` 和内容脚本发来的消息都只认已绑定的标签页 id，而它指向别的窗口的页面，两者都被丢掉。
- 关掉侧边栏再打开时，侧边栏页面重新加载，初始化时用户刚在这个窗口点了插件图标，最后用过的窗口就是它，所以能绑对。

日志里没有只因为闲置而失败的记录，所有失败都对得上别的窗口里的切换。

### 31.3 改法

- 新增 `src/lib/panel-tab.js`，纯函数：
  - `activeTabQuery(ownWindowId)`：知道自己的窗口时 `{ active: true, windowId }`，不知道时退回 `{ active: true, currentWindow: true }`，不再用 `lastFocusedWindow`。
  - `inPanelWindow(windowId, ownWindowId)`：`onActivated` 只理会侧边栏所在窗口里的切换；不知道自己的窗口时都理会。
  - `isPanelActiveTab(tab, ownWindowId)`：是不是本窗口的当前标签页；不知道自己的窗口时一律不算。
  - `shouldRefreshOnUpdate`：已绑定的标签页加载完成或网址变了，或者本窗口的当前标签页加载完成或网址变了（兜底）。
  - `shouldRebindOnMessage`：本窗口的当前标签页发来消息、侧边栏却没绑在它上面时重新找（兜底）。
- 侧边栏打开时用 `chrome.windows.getCurrent()` 取一次所在窗口的 id，记在 `state.windowId`，之后不再变。侧边栏是点插件图标打开的，打开的那一刻用户正在用的就是这个窗口，所以就算 `getCurrent` 在侧边栏里指的是最后用过的窗口，打开时取到的也是对的。
- 原来的 `refreshTab` 拆成 `bindActiveTab`（找标签页、要快照）和串行执行的 `refreshTab(reason)`：找的过程中又来的请求等这一次结束后再找一次，只记最后一次的原因，免得前一次的快照晚到、套在后一次找到的标签页上。`refreshTab` 返回正在执行的那一轮，进行中又来的调用拿到的也是它，补找的那一次做完才结束，所以初始化等它之后再整体渲染时，标签页已经绑好、快照已经到了（和 v0.23 一样）。
- 新增两个触发：`tabs.onReplaced` 里被替换的是已绑定的标签页；侧边栏的 `visibilitychange` 变回可见。
- 调试日志：
  - `createTraceLog` 把连续相同的操作（action）和错误（error）合并成一条，记 `repeat` 和 `lastAt`；合并时换成新对象，之前 `list()` 拿到的不变；翻页、请求这些事件不合并。`formatTrace` 在合并过的行尾写"（连续 N 次，最后一次 HH:MM:SS.mmm）"，下一条的间隔从最后一次算起。
  - "拿不到快照"写明触发原因（打开侧边栏、切换标签页、页面加载完成或网址变了、本窗口的阅读页发来消息、Chrome 替换了标签页、侧边栏重新可见）和绑定的是不是得到的页面，不写网址和标签页 id。
  - 后来用户指出几百条内容一样的日志没有意义。上面的写法把触发原因放在 detail 里，切换标签页和页面加载完成交替出现时（比如在本窗口里浏览别的网站）还是合并不起来。改成：操作和错误可以带 `tally`（分类计数用的一小段文字），判断是不是同一件事时不看它；合并后的那条去掉 `tally`，改记 `tallies`（`[[tally, 次数], ...]`，按第一次出现的先后排，有的带有的不带时不带的记在"未注明"下）。"拿不到快照"的 detail 只留"是不是得到的页面；错误文字"，触发原因放进 `tally`。整理成文字时合并过的行写"（连续 N 次，最后一次 HH:MM:SS.mmm；切换标签页 x 次，页面加载完成或网址变了 y 次）"，没合并的写"（触发原因）"。中间插进别的事件就另起一行，先后顺序不受影响。
  - 日志开头加一行：绑定的标签页是不是得到的页面、内容脚本有没有响应、侧边栏所在窗口是否已确定。

提示词没动，`PROMPT_VERSION` 不变。

### 31.4 测试

- `test/panel-tab.test.js` 新增 6 条：两个窗口的场景下，查询条件、切换标签页的过滤、本窗口当前标签页的判断、更新事件（包括绑错到别的窗口后刷新本窗口的阅读页能重新找）、消息触发的重新绑定，以及不知道自己的窗口时的退路。
- `test/trace.test.js` 先新增 5 条，后来按原因分别计数时又加 3 条（原因不同也合并、按原因计数和顺序、错误文字不同不合并；带和不带 tally 混在一起、空白 tally、调用方传的 tallies 不算数；从记录到整理成文字走一遍）。前 5 条：连续相同的操作合并、错误也合并、字段或类型不同和隔着别的事件不合并、翻页这类事件不合并、调用方传的 `repeat` 和 `lastAt` 不算数、合并换新对象且不占上限、`formatTrace` 的写法和间隔。
- 侧边栏没有单测，`node --check` 通过。全部测试 777 条变成 791 条。

### 31.5 要在浏览器里验证的点

- `chrome.windows.getCurrent()` 在侧边栏里取到的是侧边栏所在的窗口（按上面的分析，就算不是，打开时取到的也是对的）。
- 两个窗口各开一个侧边栏时各管各的。
- 侧边栏变回可见、页面被替换这两个兜底只是多要一次快照，正常情况下不影响什么；变回可见时快照会让日志里多几行"页加载（快照）"。

### 31.6 提交

1. `feat(trace): 连续相同的操作和错误合并成一条，记次数和最后一次的时间`（25f2719）：`trace.js`、`trace.test.js`。
2. `fix(sidepanel): 侧边栏只跟自己所在窗口的当前标签页，别的窗口里切标签页不再把它拉走`（2a08528）：`panel-tab.js`、`panel-tab.test.js`、`sidepanel.js`。
3. `docs: 补充 v0.24 侧边栏只跟自己所在的窗口，版本号改为 0.24.0`（17679b9）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。
4. `fix(sidepanel): 找标签页进行中又来的调用也等这一轮做完`（2f230fb）：`sidepanel.js`、`docs/development.md`、`docs/plan.md`。复查时发现第 2 笔里进行中又来的调用会马上返回，初始化可能在快照到之前就整体渲染，改成返回正在执行的那一轮；步骤 26 补上要留意的快照日志。
5. `feat(trace): 连续拿不到快照时不管触发原因是否相同都合并成一条，按原因分别计数`（148b1e1）：`trace.js`、`trace.test.js`、`sidepanel.js`。
6. `docs: 补充调试日志按原因分别计数的说明`（067a800）：`docs/development.md`、`docs/plan.md`。

## 32. v0.25：章内页序号改正，清掉跨页段落的碎片结果

### 32.1 背景

用户截图：章节第一页（左页，章标题所在页）最后一段跨到第二页（右页），右页页首只剩一句几个字的段尾，这几个字变灰了，侧边栏段落 tab 里单独有一张卡片，判成"修饰过渡、可跳过"，理由是"承接上文的过渡短语"；左页上这一段的前大半没有任何划线。

调试信息里的页列表：这一章的页 id 依次是 `chapter08.xhtml-356-0`、`chapter08.xhtml-2851-1281`、`chapter08.xhtml-5728-2562`……，idx 一列是 -1、0、1、2、3。分段预览里这一段是完整的一段（2449 之后直接是 2899，中间没有以 2851 开头的段落），批次日志里有一批 1 段 140 字，正是这整段的补充分析。

### 32.2 原因

- 页块 id 最后那个数是页顶像素，章节第一页是 0。第 1 节按页底像素理解，`content.js` 算 `round(px / 页高) - 1`，第一页成了 -1，第二页成了 0。
- `segment.js` 判断已加载的第一段是不是完整段落时，把"所在页序号为 0"当成章首页（章首页的第一段一定完整）。序号错位后，第二页被当成了章首页。
- 打开或重开侧边栏时，阅读器的滑动窗口里常常已经没有章节第一页，侧边栏拿到的页从第二页开始，第二页页首接着第一页的那一小截就被当成完整段落（`partialStart` 为 false）发给了模型。模型只看到几个字，判成可跳过。
- 之后往回翻、第一页加载回来，分段恢复正常，整段（id 是它在第一页的起点）作为补充轮分析了一次。但那一小截的结果（id 是第二页的起点）还在存储里，内容脚本按结果存下的范围画线，不看当前分段，所以那几个字一直是灰的，侧边栏也一直有那张卡片。

页序号只用在这一处判断和调试信息的页列表上，别的地方不受影响。

### 32.3 改法

- `content.js`：`pxBottom` 改名 `pxTop`，`pageIndex = round(pxTop / pageHeight)`，章节第一页为 0。`points.js` 解析页 id 得到的 `bottom` 改名 `top`，只用于排序，结果不变；各处"页底像素"的说明改成"页顶像素"。
- 碎片结果：一条结果的范围被另一条起点更靠前的结果完全盖住（`r.start < x.start` 且 `r.end >= x.end`），x 就是碎片。正确分段出来的段落互不重叠，所以这样判断不会误伤；部分重叠的两条都留着。
  - `analyzer.js` 新增 `coveredResults(results)`（碎片 id 到盖住它的结果 id 的映射，盖住它的不止一条时取结束最靠后的）和 `dropCoveredResults(session)`：删掉碎片；要点和本章清单里引用碎片的出处改成盖住它的那段（去重）；小节重点记录里选在碎片上的句子去掉（那句的 3 级划线本来就记在碎片的结果里）。
  - 读入本章（`loadSession`）时清一次，有删掉的就写回存储（正文上画线读的是存储里的结果）；每批结果写完、应用小节重点之前再清一次。删掉时调试日志记一条操作"清掉碎片结果"，写章节 id 和段落 id。
  - 整段还没分析时不删，那一小截照旧显示，等整段分析完再清，不会出现空档。
- 被盖住的段落不再分析：`sections.js` 新增 `coveredByResult(p, results)`，`selectCandidates` 排除这样的段落，`readySections` 和 `sectionTopStatus` 把它算作"永远不会分析"（有着落）。否则当前分段里如果还切出那一小截，清掉它的结果后它会再被分析一次，分析完又被清掉，反复发请求。

提示词没动，`PROMPT_VERSION` 不变。

已知没处理的两种情况：
- 整段当初是作为半截结尾（`partialEnd`）分析的（章节切换或生成清单时会这样），它存下的终点停在第一页，盖不住第二页页首那一小截，碎片不会被清掉。这时用"清除本章缓存"重新分析这一章。
- 当前分段里如果还切出被盖住的那一小截，侧边栏段落 tab 里它的卡片会一直显示"待分析"（`statusOf` 没有为它单列状态）。只影响显示，不会发请求；页序号改正之后只在分段判断出错的少数版式下出现。

### 32.4 测试

- `test/static-pages.test.js`：content.js 的 vm 测试环境可以放假的页块，新增 1 条，按实际的页 id 格式检查 `pxTop` 和 `pageIndex`（章节第一页为 0，读不到页高时为 null）。这条在旧公式下失败。
- `test/segment.test.js`：`partialStart` 那条补上章内第二页、页首没有缩进的情况；重新分页的测试数据从章内第二页排起（章节第一页的页顶像素总是 0，两套版式的第一页 id 相同，按 id 直接覆盖）。`test/helpers.js` 的 `makePage` 按页顶像素生成页 id。
- `test/sections.test.js` 新增 2 条：`coveredByResult` 的各种情况；被盖住的段落在小节里算有着落。
- `test/analyzer.test.js` 新增 7 条：`coveredResults`、`dropCoveredResults`、`selectCandidates` 排除被盖住的段落、读入时清理并写回存储和记日志、没有碎片时不写存储、整段分析完一起清掉碎片、整段已有结果时碎片段落不再发请求。
- 全部测试 791 条变成 801 条。

### 32.5 要在浏览器里验证的点

见 `docs/development.md` 的步骤 27：页列表的 idx 从 0 开始；出过问题的那一页刷新后不再变灰，日志里有一行"清掉碎片结果"；重开侧边栏时拿到的页不从章节第一页开始，第一段显示"头半"，不会被分析。

### 32.6 提交

1. `fix(content): 页序号按页 id 里的页顶像素算，章节第一页为 0`（a1657fb）：`content.js`、`segment.js`、`points.js`、`refill.js`、`config.js` 的说明和对应测试。
2. `fix(analyzer): 清掉被整段结果盖住的碎片结果，被盖住的段落不再分析`（6604f16）：`analyzer.js`、`sections.js` 和对应测试。
3. `docs: 补充 v0.25 章内页序号和碎片清理，版本号改为 0.25.0`（125fd7a）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 33. v0.26：分号不再算句末

### 33.1 背景

用户截图：一句"……：有些 A，却不 B；有些 B，却不 A。"这样两面对举的话（全句 79 字），前半句画成重点色（3 级），后半句画成普通的观点色。用户的意见：这是同一个意思的两面，不该是两种分类。

### 33.2 原因

- `units.js` 把分号和句号一样当句末，这句话切成两个编号，正好在分号后面断开。
- 提示词只说"以逗号或冒号结尾的编号和后一个编号是同一句"，分号结尾的不算，模型把两半当成两句独立的话。
- 本节重点按编号把选中的一句标成 3 级。这次只选中前半句，3 级用单独的颜色，盖住了类型色。

这和第 19 节（v0.12）记下的"同一句切成几块时统一类型、整句一起选"是同一类问题，当时没做。

### 33.3 改法

- 分号（全角、半角）从句末标点里去掉。一句话到句号、问号、叹号（和省略号）为止，不超过 80 字就是一个编号。
- 超过 80 字的长句分两级切：先在分号处切开、贪心合并；合并后还超过 80 字的块，再在它里面的逗号、冒号处切开、贪心合并，逗号、冒号的块不跨分号合并。分号如果和逗号同级，贪心合并会为了凑满 80 字，断在分号后面那半句的逗号处。
- 分号后面紧跟的收尾符号（引号、括号）归入前一块，和以前分号算句末时一样；成对括号里不超过 80 字时，里面的分号和逗号、冒号一样不算切分点。
- 长句切出来的块少于 20 字时并入相邻的块（第 3 步原有的规则），所以分号后面太短的半句不再单独成为编号。
- 提示词里"同一句"的说明改成"前一个编号以分号、逗号或冒号结尾"。
- 切句规则和提示词都变了，`PROMPT_VERSION` 从 11 改为 12。

没做第 2 种办法（本节重点选中长句里的一块时，把 3 级扩到同一句的其他块）：重点线可能有一百多字。先看这次的效果。

代价：带分号的句子编号变长，划线粒度粗一些；超过 80 字的"第一……；第二……；第三……"仍然在分号处切开。

### 33.4 测试

- `test/units.test.js`：句末标点那条去掉分号；新增 6 条分号的测试：不超过 80 字的句子不在分号处切（全角、半角）；长句先在分号处切，不断在分号后面那半句的逗号处（同时对照分号和逗号同级时的结果）；分号块贪心合并；分号块还超长时再按逗号切；分号后面太短的半句并回前一块；分号后面的收尾符号归入前一块、括号里的分号不切。其中 4 条在旧代码下失败，另外 2 条防的是把分号和逗号放在同一级。测试用的句子是自造的。
- `test/prompt.test.js`、`test/analyzer.test.js`：提示词版本 12，"同一句"的说明带分号，版本号 11 的旧会话被丢弃。
- 全部测试 801 条变成 807 条。

### 33.5 要在浏览器里验证的点

见 `docs/development.md` 的步骤 28：带分号、不超过 80 字的句子不再分成两种颜色，被选成重点时整句是紫色；超过 80 字的长句在分号处断开。

### 33.6 提交

1. `fix(units): 分号不再算句末，长句先在分号处切，提示词版本改为 12`（23effa9）：`units.js`、`config.js` 的说明、`prompt.js` 和对应测试。
2. `docs: 补充 v0.26 分号不再算句末，版本号改为 0.26.0`（e2a46b6）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 34. v0.27：同一术语的不同写法合并成一条

### 34.1 背景

用户截图：侧边栏术语里有两条，名字只差一个"的"，是同一个术语，两条的解释侧重点还不一样。

### 34.2 原因

- 术语整本书存一份，按匹配键（`termKey`：去掉末尾括号，英文字母转小写）去重。只差一个"的"的两种写法匹配键不同，都存了下来。
- 每批发送前，缓存里出现在本批正文里的术语列成"已解释过"。正文里是另一种写法时找不到，模型就又解释了一遍。
- 侧边栏只显示正文里出现过的术语，两条都显示出来，说明书里前后两种写法都用了。

### 34.3 改法

- `points.js` 新增 `termLooseKey`：在匹配键的基础上再去掉"的"、间隔号（· ・ • ‧）、空白和各种连字符、破折号。只用来比较两个术语名是不是同一个术语，不用来在正文里找术语，所以正文里普通的"X的Y"不会被认成术语。
- 术语条目多一个可选字段 `aliases`（没有别名时不带）。`analyzer.js` 的 `addTerms` 按宽松键去重：宽松键已有的不新加一条；写法和那一条已有的写法匹配键都不同时，记成它的别名，解释仍是最早的那条。
- `termsInText` 的术语名或任何一个别名出现在正文里都算出现，侧边栏显示不用改。新增 `termNamesInText`，返回正文里实际出现的写法，列给模型的"已解释过的术语"改用它。
- 读入术语缓存（`normalizeTerms`）时，宽松键相同的几条合并成一条，保留最早的那条和它的解释，后面几条的写法（连同它们自己的别名）记成别名；有合并就写回存储，调试日志记一条操作"合并重复术语"，只写条数。写回失败只在控制台警告，不影响分析。
- 提示词没动，`PROMPT_VERSION` 不变。

已知没处理：两个确实不同、只差一个"的"（或只差间隔号）的术语会被合并成一个，后出现的那个没有自己的解释。用户说先这样，遇到再说。同一术语完全不同的译法（比如两个不同的译名）认不出来。

### 34.4 测试

- `test/points.test.js` 新增 3 条：`termLooseKey` 的各种写法；`termsInText` 按别名匹配，宽松键相同但不是任何一种写法时不算出现；`termNamesInText` 返回正文里的写法。
- `test/analyzer.test.js` 新增 3 条：同一批和后面批次里的不同写法记成别名、名单里列正文里的写法；读入时合并已有的重复、写回存储、记日志；没有重复时不写存储、不记日志、别名照样读回来。这 3 条在旧代码下失败。测试用的术语是自造的。
- 全部测试 807 条变成 813 条。

### 34.5 要在浏览器里验证的点

见 `docs/development.md` 的步骤 29：出过两条的术语刷新后只剩一条，日志里有一行"合并重复术语"。

### 34.6 提交

1. `fix(terms): 只差"的"、间隔号的术语写法算同一个，记成别名，已存的重复读入时合并`（de990d0）：`points.js`、`analyzer.js`、`config.js` 的说明和对应测试。
2. `docs: 补充 v0.27 同一术语的不同写法合并，版本号改为 0.27.0`（a7ee33a）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 35. v0.28：并列的条目一起判断划线

### 35.1 背景

用户截图：书里分三段逐条讲"第一个问题是……""第二个问题是……""第三个问题是……"，只有第一条划了观点线，后两条都没划。三段都没被标成可跳过。

### 35.2 原因

- 提示词里"连在一起的一组条目要一起判断"只管 skippable，划线没有对应的要求。
- 划线规则写着"要点句一段通常一两句，宁少勿多。不是每段都要划"，模型逐段单独判断，后面几条它觉得可划可不划，就没划。
- 不是分批造成的：前面批次的输出留在本章的对话历史里，模型分析后面的条目时看得到第一条怎么划的。

和 v0.26 的分号问题不是一回事：那次是同一句话被切成两个编号，这次是分在几段里的并列条目。

### 35.3 改法

- 提示词 key 说明里，在"宁少勿多"那行后面加一行：并列的一组条目（列表的各项、几个步骤，或者"第一……第二……第三……"这样逐条讲的内容）要一起判断划线；每一条里点明这一条讲什么的那句，要么都划，要么都不划，一起划时放进同一类；这组条目有的在前面批次已经发过时，后面的条目照前面的划法划。
- `PROMPT_VERSION` 从 12 改为 13。

没做代码里识别"第一、第二"这类字样来补划线：写法变化太多，容易误判。

代价：这是提示词规则，模型不保证每次照做；条目很多的长列表划线会比以前密。

### 35.4 测试

- `test/prompt.test.js` 新增 1 条：新规则的措辞和位置（在 key 说明里、"宁少勿多"之后），skippable 那条原来的规则仍在。提示词版本 13。
- `test/analyzer.test.js`：版本号 12 的旧会话被丢弃。
- 全部测试 813 条变成 814 条。

### 35.5 要在浏览器里验证的点

见 `docs/development.md` 的步骤 30：分几段逐条讲的并列条目，每条点明内容的那句都划或都不划；跨两批的条目，后面的照前面的划法。

### 35.6 提交

1. `fix(prompt): 并列条目要一起判断划线，每条点明内容的那句要么都划要么都不划，提示词版本改为 13`（3ce28f3）：`prompt.js` 和对应测试。
2. `docs: 补充 v0.28 并列条目一起判断划线，版本号改为 0.28.0`（f456821）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。

## 36. v0.29：补上并列条目规则的漏洞

### 36.1 背景

v0.28 提交后，用户让 Fable 只读审查最新的提示词，看有没有规则冲突、能不能合并或写得更好。审查没有调用模型，关于模型会怎么读的判断都是从措辞推断的。

### 36.2 审查发现，和这次的取舍

用户问怎么选才能保证效果又不过度拟合。定的原则：改提示词前先确认问题出在模型；只补刚加的规则自己留下的漏洞，不为没见过的情况加规则。

这次改的：

- v0.28 的规则没管 minor：模型把后几条放进 minor 也算照做，选句时 minor 排在所有 2 级之后，最先被裁掉。
- "要么都划，要么都不划"没有选择标准，"都不划"也满足规则，和"宁少勿多"放在一起，模型可能连第一条也不划。
- 几条写在同一段时，和"一段通常一两句"冲突。
- 条目开头的"其次""第二"可能被当成指代前文，按"单独读得懂"判成不划，整组跟着不划。
- 范围写得宽，例子里按先后讲的经过也可能被当成并列条目逐条划；条目里所有句子都可能被读成要一致。
- 跨批次的"照前面的划法"没说包括哪些，补充轮里方向也对不上。
- "一组条目"在 skippable 和划线规则里各定义一次，范围不同：模型可能把组里一条标成可跳过，那条的划线被代码清掉。
- 小节名单的开头（user 消息）只说"给出每节的重点句"，没带"没有明确核心的小节不给"。

先不改的（没见过因此出错，或者改动面大）：

- 归纳全节结论的小结段落标 core 还是 repeat：读过这一节的读者读小结不会多知道什么，按现在的定义可以跳过，本节重点从这一节最初提出结论的那句去选，维持现状。
- 被切成两个编号的长句当本节重点：v0.26 后只有超过 80 字的句子会切开，少见。
- filler 的例外没说标什么；填 false 的清单里列了 heading、exercise（代码会强制）；"同一句的几个编号"没限定同一段；条目类型不同时按多数定。
- key 说明整块重写、删掉重复的"不写"：收益只是读起来顺，可能把修过的问题带回来。
- 选句按组保留（模型标出哪几句是一组，选句整组保留或整组放弃）：要改输出格式、校验和 `mark-select.js`。审查用合成数据跑了 `selectSpans`：一批 10 段、候选占正文约 27%，三条并列句都给了候选，比例 0.2 时只画出第一条，0.3 时三条都画出。用户截图里的问题是模型没给还是选句裁掉，还没确认，先在浏览器里分辨（见 36.5）。
- 首轮消息"章节："给的是章节文件名，这是之前问过用户要不要换成章节标题的那件事。

### 36.3 改法

- skippable 的通用规则改成：并列的一组条目要一起判断，skippable 保持一致，有一条不能跳过就整组都填 false，前面批次已经发过的条目也算。并列的一组条目在这里定义一次：列表的各项、几个步骤，或者作者用"第一……第二……第三……"这样逐条讲的几个观点、原因、问题或做法，可以都写在一段里，也可以每条占一段。列表的各项和几个步骤不加限定，和 v0.13 原来的"连在一起的一组条目（列表的各项、几个步骤）"一样，可跳过一致的范围不缩小（v0.13 加这条是因为练习题的选项被跳过了几个，现在练习题另有 exercise，但罗列例子、数据的列表同样要一致）；只有"第一……第二……"这种逐条讲的才限定内容，免得例子里按先后讲的经过也被当成并列条目逐条划线。仍在两张清单之前（v0.13 的位置）。
- key 里的并列条目规则引用这个定义：判断时把整组一起看；每一条里点明这一条讲什么的那句，有一条值得划就每条都划，都不值得划时每条都不划；都划时放进同一类，是否放进 minor 也要相同；几条写在同一段里时这一段的要点句可以超过两句；"第一""其次""最后"不算指代前文的词；条目里其他的句子照常判断；有的条目在前面批次已经发过时，照已经发过的条目划（划没划、哪一类、在不在 minor）。
- `SECTIONS_HEAD` 加上"没有明确核心的小节不给"。批次消息和单独的小节重点请求都用它。
- `PROMPT_VERSION` 从 13 改为 14。

### 36.4 测试

- `test/prompt.test.js`：并列条目那条改成检查新措辞和位置（在"宁少勿多"之后、"单独读得懂"之前），"并列的一组条目指"只出现一次，"连在一起的一组条目"已经没有；skippable 那条检查新的定义；小节名单开头的两处原文断言同步；提示词版本 14。
- `test/analyzer.test.js`：版本号 13 的旧会话被丢弃。
- 全部测试仍是 814 条。

### 36.5 要在浏览器里验证的点

见 `docs/development.md` 的步骤 31：并列条目仍只划了几条时，把划线比例临时调到 40%，分辨是模型没给还是选句裁掉；是后者再做选句按组保留。

### 36.6 提交

1. `fix(prompt): 并列条目的划线规则补上判断标准、minor 一致和序数词，条目只定义一次，小节名单加上例外，提示词版本改为 14`（34b7e63）：`prompt.js` 和对应测试。
2. `docs: 补充 v0.29 并列条目规则的补充，版本号改为 0.29.0`（d10ce59）：`manifest.json`、`package.json`、`docs/development.md`、`docs/plan.md`。
3. `fix(prompt): 并列条目的定义里列表各项和步骤不加限定，可跳过一致的范围不随合并缩小`（cc697b1）：`prompt.js` 和对应测试。提交第 1 笔后自查发现，合并定义时把可跳过一致的范围也缩小了，改回列表各项、几个步骤不加限定。提示词版本仍是 14：v0.29 还没发布，输出格式也没变。
4. `docs: v0.29 并列条目的定义改回列表各项和步骤不加限定`：`docs/development.md`、`docs/plan.md`。

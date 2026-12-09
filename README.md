# 得到读书助手 v0.1

Chrome MV3 插件，用在得到网页版电子书阅读器上。插件给每个段落标出它的作用（核心论点、论据、案例、修饰过渡、重复），写一句概括；可以跳过的段落额外说明原因；每章末尾可以生成一份要点清单。读者靠这些放心跳过修饰和重复的内容，又不会漏掉信息。

没有依赖，没有构建步骤。分段规则目前没有用真实样本校准，所以带了调试视图和"导出样本"功能。

当前状态：单测通过，浏览器里尚未验证。

## 工作方式

- 内容脚本读取阅读页 DOM（每个字是一个 svg text 节点），把页数据发给侧边栏。
- 侧边栏按 offset 和版式信号把页数据切成段落，再调用 DeepSeek 分析，结果存进 `chrome.storage.local`。
- 内容脚本读取结果，在正文 svg 上叠加高亮层，不修改任何文字节点。
- 高亮规则：正文只划每段的关键句（模型挑出来的句子，一段里可以划多处），可跳过的段落变淡，段落类别（核心论点、论据、案例等）在侧边栏看；划线占比在调试 tab 看。
- 只有侧边栏打开时才会分析（调用放在侧边栏页面里，避免 service worker 被回收打断长请求），这同时也控制了花费。

## 加载和验证步骤

1. 打开 `chrome://extensions`，开启开发者模式，点"加载已解压的扩展程序"，选择本项目根目录。
2. 刷新得到的阅读页（插件装好之前打开的页面没有加载内容脚本）。
3. 点插件图标，打开侧边栏。如果一直提示"请刷新阅读页"，检查两点：地址栏域名是不是 dedao.cn（内容脚本只匹配 `*.dedao.cn`）；Elements 里 `reader-book-wrapper` 外面有没有套 iframe（内容脚本只注入顶层页面）。
4. 不填 key，先看"调试"tab：页列表应有约 9 页、每页几百字，分段预览里每段长短合理。显示 0 页说明选择器没对上；整章只有一段或每行一段说明阈值不对。
5. 先关掉 Relingo 并刷新阅读页，再点"导出样本"，把下载的文件放进 `fixtures/`（该目录已被 git 忽略，只留本地）。Relingo 会改页块内容，不关会干扰分段校准。
6. 在"设置"里填 DeepSeek API key，点"测试连接"。注意：自动分析默认开启，保存 key 后会立刻开始分析已加载的页。
7. 往后翻页，观察段落卡片、正文高亮和调试 tab 里的批次日志：第二批起"缓存命中"应大于 0；批次耗时要短于你读完新加载那几页的时间，否则预加载余量不够。

## 运行测试

用 Node 内置测试运行器，开发时用的是 Node v24，没有 npm 依赖：

```
npm test
```

等价于 `node --test "test/**/*.test.js"`。方案里写的 `node --test test/` 在 Node 24 下会把 `test/` 当成模块路径而报错，所以改用显式的 glob。测试全部使用 mock fetch，不会调用真实的 DeepSeek API。

## 目录

```
manifest.json
src/background.js          点击图标时打开侧边栏
src/content/content.js     classic script：读 DOM、上报、画高亮、导出样本
src/content/content.css    高亮层样式
src/lib/config.js          常量：阈值、标签、默认设置、存储 key
src/lib/segment.js         页数据 -> 段落
src/lib/units.js           段落 -> 句子级单元（提示词编号和划线的单位）
src/lib/prompt.js          system prompt 与每轮 user 消息
src/lib/validate.js        解析和校验模型返回的 json
src/lib/deepseek.js        调用 API，重试、超时、错误
src/lib/analyzer.js        每章一个会话：分批、排队、调用、写结果
src/sidepanel/             界面与调度
test/                      node --test
```

## 存储

所有数据都在 `chrome.storage.local`，key 如下：

- `dra:v1:settings`：设置，API key 只存在这里。
- `dra:v1:session:<书key>:<章节id>`：一章的对话历史、分析结果、失败次数、要点、批次日志、累计 usage，以及提示词版本号。提示词版本变了（比如从 v0.1 升到 v0.2），旧会话读取时会被丢弃，这一章重新分析。
- `dra:v1:result:<书key>:<章节id>`：只含高亮需要的字段（范围、类别、是否可跳过、划线句的范围），供内容脚本读取。

## 已知待验证项

- 分段规则还没用真实样本校准，导出样本后再调 `src/lib/config.js` 里的 `SEGMENT` 阈值。
- 书 ID 的取法没确认，调试 tab 里会显示当前推导出的 key。
- 阅读器预加载的页数够不够，要用批次耗时和翻页速度来对照判断。
- 正文有没有字体混淆，需要通过导出样本检查。
- baseUrl 换成别的域名，需要在 `manifest.json` 的 `host_permissions` 里加上对应的域名。

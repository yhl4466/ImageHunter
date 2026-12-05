# ImageHunter 3.4.1 · 自然语言驱动的图片采集工作站

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=node.js&logoColor=white"></a>
  <a href="tests"><img alt="tests" src="https://img.shields.io/badge/tests-121%20passing-brightgreen"></a>
  <a href="storage/db.mjs"><img alt="SQLite" src="https://img.shields.io/badge/storage-SQLite%20WAL-003B57?logo=sqlite&logoColor=white"></a>
  <a href="ai/providers.mjs"><img alt="AI" src="https://img.shields.io/badge/AI-cloud%20%7C%20local%20%7C%20none-8b6cf0"></a>
  <a href="https://github.com/yhl4466/ImageHunter"><img alt="GitHub stars" src="https://img.shields.io/github/stars/yhl4466/ImageHunter?style=flat"></a>
  <a href="https://github.com/yhl4466/ImageHunter/commits/main"><img alt="last commit" src="https://img.shields.io/github/last-commit/yhl4466/ImageHunter"></a>
</p>

用一句话描述你想要的图片,系统自己想办法找到它:

**自然语言需求 → AI/规则理解 → 自动发现来源 → 递归爬取 → 规则筛选 → 下载归档**

AI 只负责理解意图与生成搜索策略;真正的抓取、解析、筛选、下载仍然由传统爬虫内核完成。
原有的多源搜索、手动 URL 采集、任务管理、SSE 实时更新全部保留。

## 〇、3.4.1 搜索覆盖与多语言证据

3.4.1 修复真实任务"AI 接受 8、任务接受 0":主体括号拆分、名称+作品组合证据、动态工具目录、覆盖计划/缺口、AI/本地/最终三层漏斗、页面类型门与图片级证据门。

- 真实历史任务 `task_f9b776a6-eaa` 的根因与离线回放:[docs/DIAGNOSIS-3.4.1.md](docs/DIAGNOSIS-3.4.1.md)
- 交付、真实运行、UI 截图与限制:[docs/ACCEPTANCE-3.4.1.md](docs/ACCEPTANCE-3.4.1.md)
- 权威真实任务 `task_19707b81-10b`:6 个种子、153 条候选、10 通过/143 待复核、1 张去重后下载(看图确认为伊蕾娜)
- 同代码另一次运行 `task_859b4a6b-3f9` 只找到资料页,本地准入 0,系统如实结束为无来源,不回退规则搜索凑数
- 测试:`npm test` → **121 / 121 通过**

## 〇、3.4 专项修复(AI 真实运行 / 任务生命周期 / 可观测性)

3.3 的 AI Search Agent 在独立测试里能跑,但真实服务器初始化时会被一个错误条件(`!this.searchFn`)静默关闭。3.4 修复了这条生产路径,并把整条任务链路改成"先建任务、后台执行、全程可观测":

| 问题 | 3.4 的处理 |
| --- | --- |
| AI 配置了却不运行 | `searchFn` 只作为规则降级来源,绝不参与 AI 启动判断;真实服务器回归测试验证模型请求、Action 解析与工具调用 |
| 搜索结束才建任务 | 创建接口 100ms 级返回 Task ID,需求解析/AI 搜索/搜索/检查/审核/爬虫/筛选/下载全部在后台流水线执行 |
| 只有一个 RUNNING | 任务状态与阶段分开持久化(需求解析、AI 规划、搜索、检查、来源审核、爬虫、提取、筛选、下载、无来源、无有效图片、待复核、中断等) |
| 界面长时间不动 | 任务详情新增实时活动流:每轮模型请求/返回、原始 Action、逐引擎搜索开始/结束、网页检查、候选准入、抓取与下载;阶段时长与"最后活动"实时计算,长时间无活动显示停滞提示 |
| 事件只在内存 | 所有活动写入 `task_activities` 表,eventId 为数据库自增主键;刷新、断线、重启后按 id 补齐,支持分页与归档 |
| 模型输出不透明 | `ai_runs`/`ai_steps` 保存 Provider、模型、Task ID、Run ID、阶段、轮次、tokens、延迟、缓存、原始响应、解析后的 Action、工具输入与真实结果、Prompt 版本与哈希 |
| 网页检查是装饰 | 检查到的标题/描述/正文/标签/图片 alt 进入实体证据;摘要命中但页面未确认只能待验证;页面与摘要矛盾会明确标记 |
| AI 拒绝后静默凑数 | 仅 AI 未配置/技术故障且用户允许时才降级规则搜索;AI 正常完成但没有合格来源时明确进入"没有合格来源",不启动旧搜索 |
| 图片库混杂 | 正式图片库/待复核/拒绝记录三层保留,默认只展示通过相关性+质量筛选的图片,诊断表展示证据强度、是否已验证、页面检查结果与拒绝原因 |
| 中断任务显示完成 | 重启时爬虫阶段可续跑;AI 阶段标记 INTERRUPTED 并保留最后阶段,必须由用户恢复或重新执行 |

更完整的交付说明与真实端到端证据见 [docs/ACCEPTANCE-3.4.md](docs/ACCEPTANCE-3.4.md)。


## 一、3.0 新增能力

| 能力 | 说明 |
| --- | --- |
| 自然语言任务 | 打开首页直接写"找 20 张伊蕾娜的 4K 插画,只要 PNG,不要黑白的",系统自动完成后续步骤 |
| 需求结构化 | 主体、关键词、排除词、数量、分辨率、格式、风格、语言、时间、地点、筛选严格度 |
| 查询扩展 | 中英同义词、多语言检索式、组合查询(如"魔女"→ witch/anime) |
| 自动来源发现 | 复用 19 个图源搜索,按域名聚合打分,把"图片结果对应的来源页"整理成种子 URL,自动建任务 |
| 规则相关性筛选 | 文本 + 元数据五维评分(相关性/质量/来源/完备度/授权),带可解释理由,不使用视觉 AI |
| AI Provider 抽象 | 云端 API / 本地模型 / 无 AI 三种模式,OpenAI 兼容接口,可切换、可测试、可统计用量 |
| 任务阶段可视化 | 需求理解、来源列表、爬取进度、筛选结果、下载状态都在任务详情页 |
| 手动模式保留 | 原"手动建任务"(URL + 参数)与旧版多源搜索(/search.html)不受影响 |

## 二、快速开始

要求:Node.js ≥ 22.5(Node 24 已验证)。

```bash
npm install
npm start          # http://127.0.0.1:8787
```

打开后默认进入 **智能采集** 页:输入一句需求 → 解析需求 → 发现来源并开始采集。

- 不配置 AI 也能用:自动降级为规则解析(能力边界见下文)
- 配置 AI:设置页 → AI 模型 → 填 Base URL / 模型名 / API Key → 测试连接

环境变量:

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 8787 | 监听端口(仅 127.0.0.1) |
| `IH_DB` | `data/imagehunter.db` | SQLite 路径 |
| `IH_SECRET_FILE` | `data/.ai-secret` | API Key 加密密钥文件 |
| `IH_ALLOW_PRIVATE` | 不设置 | 仅测试用:允许抓 127.0.0.1 |

测试:

```bash
npm test           # node --test "tests/*.test.mjs"  —— 90 项
```

## 三、三种 AI 运行模式

### 3.1 云端 API(推荐)

- 任意兼容 OpenAI Chat Completions 的服务:官方、聚合网关、自建代理均可
- Base URL 例:`https://api.openai.com/v1`、`https://your-gateway/v1`
- Key 使用 AES-256-GCM 加密后写库,接口只返回 `hasKey` 与末四位
- 支持连接测试(`/models` 探活,失败再退化为一句话 chat)
- 超时、重试、错误分类统一处理,失败自动降级到规则解析

### 3.2 本地模型

- 选择"本地模型服务",Base URL 填本地推理接口,例如 Ollama:`http://127.0.0.1:11434/v1`
- Key 可留空
- 服务未启动 / 模型名错误时,连接测试会给出明确错误,解析自动降级为规则模式
- 不绑定任何推理框架,只要兼容 OpenAI 接口即可

### 3.3 无 AI 模式

- 未配置任何 Provider 即进入该模式
- 规则解析可识别:主体、数量(`20 张/5 pics`)、分辨率(`4K/1920x1080`)、格式(`PNG/JPEG`)、排除词(`不要/排除`)、风格(`壁纸/插画/摄影/图标…`)、语言、年份
- 仍然使用同义词扩展与多语言匹配,常见中英需求可用
- 限制:复杂长句、隐含风格、跨语言长尾词的理解不如 AI;矛盾条件只能做基础检测

## 四、完整链路

```
用户描述
  → IntentService:AI 解析(可用时) / 规则解析 → 结构化 intent(+ 同义词匹配词)
  → QueryExpander:主体/关键词/同义词/风格组合 → 3~6 条检索式
  → SourceFinder:多图源搜索 → 按域名聚合打分 → 取出"来源页"作为种子
  → NLTaskService:生成 auto 模式任务(域名白名单、预算、尺寸/格式、下载上限)
  → Crawler:递归抓取(robots/Sitemap/深度/并发/重试,复用 2.0 内核)
  → Relevance:文本+元数据评分 → 通过者进入下载队列,其余入库并记录过滤原因
  → DownloadService:SHA-256/pHash 去重、真实类型校验、质量筛选、落盘
```

解释性:每张图片保存 `relevance / quality / source_score / intent_match / filtered_reason`,
界面展示"相关度 xx% · 命中关键词 … · 排除词 …",不会把规则分说成视觉识别概率。

## 五、架构

```
ai/                        3.0 新增
  client.mjs               OpenAI 兼容客户端(超时/重试/JSON/用量)
  providers.mjs            Provider 管理:默认选择、缓存、用量、连接测试
  intent-rules.mjs         无 AI 规则解析
  intent.mjs               AI 解析 + 结构化校验 + 与规则结果合并
  expand.mjs               同义词/多语言查询扩展、评分词表
discovery/
  source-finder.mjs        图源搜索 → 候选来源聚合打分 → 种子 URL
core/                      2.0 内核(复用)
  crawler.mjs fetcher.mjs frontier.mjs parser.mjs ssrf.mjs robots.mjs
  relevance.mjs            3.0 新增:五维规则评分
services/
  nl-task-service.mjs      3.0 新增:自然语言 → 任务编排
  task-service.mjs         任务生命周期、评分钩子、下载闸门
  download-service.mjs api-routes.mjs event-service.mjs
storage/
  ai.mjs secret.mjs        3.0 新增:Provider 配置(加密)、用量、缓存
  discoveries.mjs          3.0 新增:来源发现记录
  db.mjs tasks.mjs urls.mjs assets.mjs logs.mjs sources.mjs
public/                    index.html 任务中心 + search.html 旧版搜索
server.mjs                 旧接口 + 新 API 一并挂载
tests/                     80 项 node:test
```

数据库迁移 v1→v6 自动执行;旧库升级只增列、不删数据(详见 [docs/ARCHITECTURE-3.0.md](docs/ARCHITECTURE-3.0.md) 与 [相关性引擎说明](docs/RELEVANCE-3.1.md))。

## 六、主要 API

统一响应 `{ ok:true, data }` / `{ ok:false, error }`;完整说明见 [docs/API.md](docs/API.md)。

```
POST /api/nl/parse           需求 → 结构化 intent + 检索式(预览,不建任务)
POST /api/nl/tasks           需求 → 发现来源 → 建任务 → 开始采集
GET  /api/nl/tasks/:id/sources  某任务发现的来源列表
GET  /api/ai/status          当前模式与用量
GET  /api/ai/providers        Provider 列表(不含密钥)
POST /api/ai/providers        新增 Provider
PATCH/DELETE /api/ai/providers/:id
POST /api/ai/providers/:id/test|default
GET  /api/ai/usage           调用次数与 Token 统计
```

2.0 的 `/api/tasks`、`/api/assets`、`/api/events`、`/api/system/*` 与旧接口 `/api/search*`、`/api/thumb`、`/api/download`、`/api/reveal`、`/api/config` 均保持不变。

## 七、数据与安全

- 数据库:`data/imagehunter.db`;下载:`downloads/crawl/<taskId>/`
- API Key:AES-256-GCM 加密(密钥在 `data/.ai-secret`),接口与日志都不输出明文
- SSRF:内网/保留地址、IPv4-mapped IPv6、NAT64、重定向逐跳复检、DNS 连接期锁定
- 网页内容不被当作指令:只有用户输入会进入模型提示;抓到的网页文本只做本地关键词匹配
- 授权状态默认 unknown,不把搜索引擎筛选当作已核实许可;不绕过登录/验证码/付费墙

## 八、已知限制

- 云端/本地模式已用本地模拟的 OpenAI 兼容服务验证;真实第三方 API 需你填自己的 Key 后自测
- 来源发现依赖图源搜索:站点限流(如 Wikimedia 429)或反爬会导致部分来源失败,任务会继续其余来源
- 评分是文本+元数据规则,同义词覆盖有限;复杂语义(如"孤独感")识别较弱
- 监控调度为 30 秒轮询;浏览器渲染按内容稀薄/动态特征触发
- 3.1 未实现登录会话管理(Cookie 加密、撤销、验证码暂停检测)
- 多站并行未做大规模压测

## 九、3.3 更新(AI 搜索代理)

搜索决策从"本地词典 + 一次查询"改为"AI 多轮搜索代理":

- **真实工具**:新增 Bing 网页 / DuckDuckGo 网页搜索(自动解包 Bing 跳转),图片搜索沿用现有引擎;网页检查复用爬虫 Fetcher + robots + 解析器。
- **多轮循环**:AI 输出 SEARCH / INSPECT / FINISH,后端执行后把真实结果(条数、错误、候选 ID、剩余预算)回传;不是"多调几次模型"。
- **候选 ID 协议**:AI 只能提交系统给出的候选 ID,不能编造 URL;finish 时再次核验,弱证据降级待验证、冲突降级拒绝。
- **预算与安全**:轮次/搜索/检查/Token/超时上限可配;AI 失败或预算耗尽按本地证据收尾,不虚构结果;SSRF、robots、频率、体积限制全部保留。
- **任务级轨迹**:«ai_runs» / «ai_steps» 记录每轮动作、查询、候选数、Token、耗时、缓存;任务详情新增「AI 搜索轨迹」。
- **无 AI 降级**:未配置模型或 agent 失败时,自动回退 3.2 规则来源发现,任务仍可运行。

真实运行(DeepSeek,2 轮/4 搜索,8238 tokens):22 候选 → 4 接受、2 待验证、16 拒绝,接受项均为真实伊蕾娜壁纸来源页;ddg-web 失败被如实记录。详见 [AI 搜索代理说明](docs/AGENT-3.3.md) 与 [3.3 验收报告](docs/ACCEPTANCE-3.3.md)。

**3.3.1 修复**:图片库默认「只看通过筛选」,导致待复核记录看起来"消失"(任务却显示入库 13)。现在:

- 任务详情的「图片记录」直接显示 **通过 / 待复核 / 被过滤** 分布,不再只写"入库 13";
- 图片库筛选下拉 **改选即刷新**,不用再点「筛选」;为空时显示该任务记录分布与「查看待复核 / 显示全部结果」快捷按钮;
- 低置信且明显是站点装饰(头像、图标、logo、占位、字体)的资源不再进入待复核。

## 十、3.2.1 修复(实体消歧与准入漏洞)

针对"搜到的网页与主体无关"的专项修复:

- **主体证据分级**:主体原文/确认别名 = strong;拉丁转写(如 elaina)= weak,只能 pending;分类学语境(同名蛾)、cosplay、排除词 = conflict,直接 reject。统一由 «discovery/entity-evidence.mjs» 判定。
- **图库路径不再参与准入**:«/photos/»、«/artwork/»、«/gallery/» 只做同分排序,不能把无主体证据的页面变成 accept。
- **AI 不能绕过准入**:pending 不会被 AI 提为 accept,reject 不会被复活;AI 只能降级或保持。重排前本地再跑一次排除词/同名实体复核。
- **查询在人工修改后重建**:解析 → 人工修改 → 重算匹配词 → 重新生成查询 → 搜索。人工改的主体/关键词/排除条件现在会进入实际查询。
- **查询利用结构化关键词**:主体、关联作品、风格、图片类型、关键属性各生成一条,全部含主体;原始描述保留为旧版对照查询。
- **图片库默认只看通过筛选**:待复核/被过滤需手动切换,并在图片上显示来源页与缺失条件。

详见 [3.2.1 修复说明](docs/FIX-3.2.1.md) 与 [3.2.1 验收报告](docs/ACCEPTANCE-3.2.1.md)。

## 十一、3.2 更新(搜索准确率与来源准入)

针对"主体是伊蕾娜,却搜来一堆无关站点"的问题,3.2 修的是**搜索链路**,不只是评分:

- **查询主体锁定**:每条查询必须含主体或其同义词;不再生成「魔女之旅」「witch」这类无主体查询;原始描述单独作为「旧版对照」查询保留。
- **来源准入审查**:候选网页按标题/摘要/URL 证据分为 accept / pending / reject;中文主体 + 仅拉丁同义词最多到 pending;同名物种/学名直接拒绝;没有通过审查的来源时返回 422 并说明,不拿域名根 URL 凑数。
- **种子可追溯**:每个种子带 query / engine / rank / title / snippet / 相关度 / 理由;discoveries 表保存全部候选与状态。
- **访问状态分离**:429、403/robots、超时分别记为 rate-limited / restricted / unreachable,不混成"内容不相关"。
- **条件四份留档**:原始描述、AI 解析、人工修改、最终执行条件都存进任务,前端「检索诊断」可逐项核对。
- **AI 文本二次排序**:只发文本,结果强制结构校验;缺主体证据的 accept 降级为 pending;模型失败保留规则判定。
- **检索诊断接口**:«GET /api/nl/tasks/:id/diagnostics» 展示查询、候选、准入、访问状态与漏斗。

对照实验(8 条合成标注):前 5 来源精确率从 **0.60 → 1.00**,无关站点零进入种子;代价是仅拉丁标题的候选进入待验证。详见 [3.2 检索准入说明](docs/SEARCH-3.2.md) 与 [3.2 验收报告](docs/ACCEPTANCE-3.2.md)。

## 十二、3.1 更新(相关性引擎)

3.1 不改变技术路线,重点是把"评分"从字符串计数升级为可解释的证据体系:

- **上下文真正进入评分**:解析器提取 title/description/H1/正文,以及每张图的 alt、title、图注、附近文字、锚文本;这些字段在 3.0 的评分器里是空的。
- **字段加权**:alt/图注(1.0)> 附近文字/锚文本(0.8+)> 页面标题/H1(0.6)> 文件名(0.55)> 正文(0.3)。
- **语义分组**:主体/属性/风格/排除 分组打分,同义词组内是"或",不再要求每个同义词都命中。
- **可解释**:每张图返回 dimensions、evidence(哪个字段命中哪个词)、missing(缺哪些条件)。
- **低置信**:缺图片局部文本时标记 `low-confidence`,入库待复核但不下载。
- **页面策略**:标题/H1/描述参与页面相关度;分类页即使暂时没图也会继续探索。
- **浏览器**:按"内容稀薄 / 动态特征 / 静态 0 图"触发,每任务 `maxBrowserRenders` 上限。
- **预算**:达到目标有效图片数即停止,候选数量不再当作有效结果。
- 明确未实现:**登录会话管理**(见 [3.1 验收报告](docs/ACCEPTANCE-3.1.md))。

详见 [相关性引擎说明](docs/RELEVANCE-3.1.md)。

## 十三、文档

- [AI 搜索代理(3.3)](docs/AGENT-3.3.md)
- [3.3 验收报告](docs/ACCEPTANCE-3.3.md)
- [实体消歧修复(3.2.1)](docs/FIX-3.2.1.md)
- [3.2.1 验收报告](docs/ACCEPTANCE-3.2.1.md)
- [检索准入(3.2)](docs/SEARCH-3.2.md)
- [3.2 验收报告](docs/ACCEPTANCE-3.2.md)
- [相关性引擎(3.1)](docs/RELEVANCE-3.1.md)
- [3.1 验收报告](docs/ACCEPTANCE-3.1.md)
- [架构与迁移](docs/ARCHITECTURE-3.0.md)
- [验收报告(3.0)](docs/ACCEPTANCE-3.0.md)
- [API 说明](docs/API.md)
- [2.0 验收报告](docs/ACCEPTANCE.md)
- [Phase 0 审查(2.0)](docs/REVIEW-AND-PLAN.md)

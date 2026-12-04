# ImageHunter 3.2 搜索准确率与来源准入

## 1. 根因分析(基于真实代码,不是猜测)

| 现象 | 代码位置 | 原因 |
| --- | --- | --- |
| 主体「伊蕾娜」被泛主题淹没 | `ai/expand.mjs» 旧 `expandQueries» | 生成 `keywords 前两个» / `单个关键词» / `同义词» 查询,例如「魔女之旅」「witch」,这些查询**不含主体**,搜索自然跑到无关摄影/壁纸站 |
| 无关站点直接成为种子 | `discovery/source-finder.mjs» | 只按域名聚合打分(known-good +4),**没有页面级证据判断**;页面只要出现就被收进 seeds |
| 种子可以"凑数" | 同上 | 每个域名兜底加 `https://domain/» 根 URL,没有任何来源证据 |
| 搜索结果只留域名 | `storage/discoveries.mjs» | 只存 domain/url/score,查询、引擎、排名、标题、摘要全部丢弃,无法追溯 |
| 条件被整体覆盖 | `services/nl-task-service.mjs» | 前端提交的是"预览里的全部字段",数组字段一律覆盖(包括空数组);无法区分"用户清空"与"没改" |
| 无法定位偏差阶段 | 全局 | 没有诊断接口,也没有 429/403/robots 与内容无关的区分记录 |

> 说明:用户确认这轮**人工改过排除条件、尺寸和格式**(300×200、格式不限、清空排除),所以"条件显示与原始描述不一致"是预期的;3.2 的目标是让这份人工条件**可追溯、可验证、贯穿全流程**,而不是把它当成 bug 改回去。

## 2. 条件数据流与优先级

优先级:**人工修改 > AI 解析 > 默认值**,且按字段独立合并。

- `conditions.original»:用户原始描述(永不覆盖)
- `conditions.ai»:AI/规则解析结果(保留)
- `conditions.manual»:前端提交的人工修改(仅记录实际提交的字段)
- `conditions.effective»:最终执行条件,写入 `task.intent»,并贯穿查询、搜索筛选、来源准入、页面评分、图片评分、下载
- 一并写入 `task.config»:`minWidth/minHeight/formats/relevanceThreshold/downloadLimit/conditions/queries/rerank»

前端任务详情「检索诊断」直接读取这四份条件,可核对"展示的条件 == 后端执行的条件"。

## 3. 查询生成(主体锁定)

`expandQueries(intent, { rawPrompt })» 规则:

1. 每条生成的查询都必须包含**主体原文或主体同义词**,否则直接丢弃(不再生成「魔女之旅」「witch」这类无主体查询)。
2. 保留旧版对照查询:用**原始描述**作为 `legacy» 查询,保留用户最初表达。
3. 查询带 `kind»(subject / synonym / styled / media / legacy / fallback)与 `reasons»,便于诊断。
4. 主体缺失时才退化为关键词兜底,并标 `includesSubject:false»,诊断里可见。

## 4. 旧版搜索的保留与整合

- `/api/search»、旧版多源搜索页、各引擎适配器完全保留。
- 旧版能力以 `legacy» 查询形式进入新版来源发现,与主体查询共用同一批引擎,作为对照与补充。
- 对照实验(同一批标注数据):旧版「宽泛查询 + 无准入」前 5 个来源精确率 **0.60**,3.2「主体锁定 + 准入」**1.00**。

## 5. 来源准入审查

每个候选页面独立评估,状态:

| 状态 | 含义 |
| --- | --- |
| accept | 标题/摘要/URL 命中主体,或有"拉丁同义词 + 风格/图库线索" |
| pending | 仅拉丁同义词、证据偏弱;进入待验证,不直接进爬虫 |
| reject | 无主体证据,或命中排除词,或疑似同名物种/学名 |
| rate-limited / restricted / unreachable | 由爬虫阶段按 429 / 403·robots / 其他失败回写,与内容相关性分开 |

关键规则:

- 中文主体 + **仅**拉丁同义词命中 → 最多 pending(避免 `Glaucocharis elaina» 这种同名蛾混入)。
- 标题/摘要出现 `(moth)/species/genus/学名» 等分类学词 + 仅拉丁命中 → reject。
- 排除词命中 → 一票否决。
- 域名知名度**不参与**准入(仅作为图片相关性里的弱来源分)。
- 没有任何 accept 时,任务创建直接返回 422 并给出候选/拒绝统计,**不拿无关来源凑数**。

## 6. 种子 URL 与溯源

种子只来自 accept 候选,每条携带:

`provenance = { query, engine, rank, title, snippet, relevance, reasons }»

`discoveries» 表(v5)保存全部候选(含 pending/reject),字段:engine/query/rank/title/snippet/status/relevance,`reason.access» 记录访问状态。禁止根 URL 兜底、随机 URL、无证据种子。

## 7. 文本型 AI 二次排序

`ai/rerank.mjs»:

- 只发送文本(需求、生效条件、标题、摘要、URL),不发图片。
- 只对规则 accept/pending 的前 12 个候选调用,结果按 prompt+候选 URL 缓存。
- 输出 JSON 经 `validateRerankPayload» 校验:未知 URL 丢弃、decision 白名单、relevance 归一到 0~1。
- **冲突降级**:AI 判 accept 但标题/摘要/URL 无主体证据 → pending;命中排除条件 → reject。
- 模型不可用/输出非法 → 保留规则判定(`applied:false»),任务继续。
- 排序结果写回 `task.config.rerank» 与候选记录,可追溯。

## 8. 诊断与可观测性

`GET /api/nl/tasks/:id/diagnostics» 返回:

- conditions(original/ai/manual/effective)
- queries(含 kind/reasons)
- candidates(状态/标题/查询/引擎/排名/相关度/拒绝原因/访问状态)
- counts 与 funnel(candidates → accepted → seeds → pages → images)
- 429/403/robots 分别计入 rate-limited/restricted,不与"内容不相关"混算

任务详情「检索诊断」面板展示以上内容,不再只给一个数字。

## 9. 数据库迁移(v5)

`ALTER TABLE discoveries ADD COLUMN engine/query/rank/title/snippet/status/relevance» + 索引 `(task_id,status)»。
只增列,旧数据 status 默认 `legacy»,历史任务不丢。

## 10. 文件清单

新增:`ai/rerank.mjs»、`tests/search-3.2.test.mjs»、`tests/rerank-3.2.test.mjs»、`tests/compare-3.2.test.mjs»、`docs/SEARCH-3.2.md»、`docs/ACCEPTANCE-3.2.md»
修改:`ai/expand.mjs»(主体锁定查询)、`discovery/source-finder.mjs»(准入)、`services/nl-task-service.mjs»(条件四份/溯源/诊断/rerank)、`services/api-routes.mjs»(diagnostics)、`services/task-service.mjs»(访问状态回写)、`storage/db.mjs»(v5)、`storage/discoveries.mjs»(溯源/状态)、`server.mjs»(discoveries 注入/浏览器清理)、`browser.mjs»(动态端口/进程清理)、`public/ui.js»(检索诊断面板)

## 11. 已知限制

- 对照数据是 8 条合成标注,不是真实站点大规模标注;真实 P@K 仍需人工标注集。
- AI 二次排序只用本地 mock 验证,未接真实 DeepSeek 跑过重排。
- 准入阈值(0.4/0.25)是规则经验值,尚未用标注集校准。
- 「不可访问/访问受限」依赖爬虫事件回写,种子创建时无法预知。
- 登录会话管理仍未实现(沿用 3.1 的明确声明)。

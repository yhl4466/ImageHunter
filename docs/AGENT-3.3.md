# ImageHunter 3.3 AI 搜索代理

## 1. 架构与职责

```
用户需求
  → 规则/AI 解析出结构化 intent(可人工修改,最终条件锁定)
  → SearchAgent(多轮)
       AI: 需求分析 / 查询规划 / 选引擎 / 读真实结果 / 决定 inspect / 调整 / finish
       程序: 真实搜索、候选 ID、URL 规范化、SSRF、robots、抓取、解析、存储
  → accepted 候选 → 种子(带 provenance)→ 3.2 爬虫 → 3.1 图片评分 → 下载
```

AI 负责搜索决策;程序负责真实执行与安全;爬虫与图片筛选沿用 3.1/3.2,未重写。

## 2. 系统提示词

独立文件:`ai/prompts/search-agent.system.md»,运行时读取,不与其他解析提示词混用。
内容覆盖:角色、最高原则、需求理解、搜索策略、语言、工具、URL 真实性、候选分析、实体消歧、网页检查、多轮迭代、来源选择、排除条件、终止条件、输出纪律、安全边界、JSON 协议。

## 3. 交互协议

每轮 AI 只输出一个 JSON:

- SEARCH:`{action:"search",searches:[{query,mode:"web|image",engines,reason,priority}],reason}»
- INSPECT:`{action:"inspect",candidateIds:[...],reason}»
- FINISH:`{action:"finish",accepted:[{candidateId,reason,evidence}],pending,rejected,summary,limitations}»

后端校验:

- action 枚举;searches 最多 6 条;engines 必须在可用列表内;
- candidateIds 必须来自真实候选;越界/不存在的 ID 返回错误并记入 limitations;
- finish 的 accepted 必须再次通过本地实体证据(3.2.1)与排除词复核,弱证据降级 pending,冲突降级 rejected;
- AI 未提及的候选统一进 pending,不静默丢弃。

## 4. 执行循环

`ai/search-agent.mjs» `runSearchAgent»:

1. messages = system + 用户需求/最终条件/工具目录/预算;
2. 每轮调用模型(json 模式),解析动作;
3. 执行动作,把真实结果(搜索条数、错误、候选 ID、候选列表、剩余预算)回传给模型;
4. 直到 finish / 轮次 / 搜索数 / 检查数 / token / 时间预算;
5. 预算耗尽或 AI 失败时按本地证据规则收尾,状态标记 `budget / ai-error / invalid-json»,不虚构结果;
6. 非法 JSON 会提示重试,连续两次非法则安全收尾。

默认预算(可在智能采集页调整):轮次 4、搜索 16、检查 6、单次结果 10、Token 60000、超时 150s、允许检查。

## 5. 搜索工具

- 网页:`bing-web»(Bing HTML)、`ddg-web»(DuckDuckGo HTML),返回页面 URL/标题/摘要;自动解开 Bing `/ck/a» 跳转,保证是真实目标 URL。
- 图片:沿用现有引擎(`engines.mjs»):bing、wikimedia、openverse、pixiv、danbooru 等;只把有来源页的图片转为候选,纯图片直链被丢弃并计数(`skippedNoPage»),不会被当成网页。
- 网页检查:复用爬虫的 Fetcher + RobotsCache + parseHtml,返回真实标题/描述/正文/图片数/链接数;robots 禁止或访问失败如实回传。

## 6. 查询生成

AI 模式:查询全部由模型生成,必须含主体/确认别名,并说明目的;程序只做数量、去重、引擎合法性校验。
无 AI / agent 失败:回退到 3.2 的规则 `expandQueries»(主体锁定)与来源准入,任务仍可运行。

## 7. URL 真实性与安全

- 候选由程序从真实搜索结果建立,ID → URL 映射;
- AI 只能提交 ID,不能提交自造 URL;finish 时再次核对 ID 存在;
- URL 规范化(去 fragment/跟踪参数)、只允许 http/https;
- inspect 走 Fetcher(SSRF 防护、重定向复检、robots、超时、体积上限);
- 图片直链与来源页分开存储(`imageUrl» vs `url»)。

## 8. Token 与执行轨迹

数据库 v6:

- `ai_usage» 新增 `task_id/stage/round/cached»;缓存命中不重复计费;
- `ai_runs»:每个 agent 运行一行(status/rounds/searches/inspects/tokens/summary/limitations);
- `ai_steps»:每轮一行(动作、请求/响应摘要、候选数、tokens、耗时、是否缓存);
- 阶段:「search-planning / query-refinement / candidate-inspection / final-decision»。

## 9. 任务详情界面

「AI 搜索轨迹」面板显示:状态、轮次、搜索/检查次数、总 Token、每轮动作与查询、搜索结果数、检查结果、接受/待验证/拒绝数量、总结与限制;
「检索诊断」继续显示条件四份、候选准入、访问状态、漏斗。

## 10. 文件与迁移

新增:`ai/prompts/search-agent.system.md»、`ai/search-agent.mjs»、`search/web-search.mjs»、`storage/ai-runs.mjs»、`tests/agent-3.3.test.mjs»、`docs/AGENT-3.3.md»、`docs/ACCEPTANCE-3.3.md»
修改:`ai/providers.mjs»(task/stage/round/cache)、`services/nl-task-service.mjs»(agent 优先 + 回退 + 轨迹 + 诊断)、`services/api-routes.mjs»(ai-trace)、`storage/db.mjs»(v6)、`storage/ai.mjs»(usage 字段/任务统计)、`public/ui.js»(预算输入/轨迹面板)、`package.json»、`public/index.html»

## 11. 真实验证(本机)

用你已配置的 DeepSeek(deepseek-chat)跑了一次真实代理(预算:2 轮/4 搜索/0 检查/12k tokens):

| 项 | 结果 |
| --- | --- |
| 状态 | done |
| 轮次/搜索 | 2 / 4(2 次图片搜索 + bing-web + ddg-web) |
| 查询 | 伊蕾娜 魔女之旅 插画;Elaina Wandering Witch illustration;官方插画设定;official art gallery |
| 候选 | 22 |
| 接受/待验证/拒绝 | 4 / 2 / 16 |
| Tokens | 7269 prompt + 969 completion = 8238 |
| 接受示例 | haowallpaper.com 伊蕾娜壁纸页 ×3、bizhi.cheetahfun.com 伊蕾娜壁纸页 |
| 失败 | ddg-web 请求失败(已如实回传,AI 在 summary 中说明) |

## 12. 已知限制

- 未做图片视觉识别,图片相关性仍是文本+元数据;
- 本次真实运行没有继续下载图片(只验证搜索/准入);图片精确率与人工标注 P@K 未测;
- ddg-web 稳定性一般;Bing 偶发限流(返回 0 条时记 error,不虚构);
- 只返回图片直链的引擎结果会被丢弃,可能降低召回;
- AI 成本随轮次/候选增长,默认预算按小任务设置,批量任务需调高;
- 登录会话管理仍未实现(沿用 3.1 声明)。

# ImageHunter 3.4 专项修复交付与验收报告

> 结论先行:本次修复已完成代码、自动化测试与一次真实 AI → 真实搜索 → 真实网页检查 → 真实爬虫 → 真实图片下载的端到端运行。
> 真实运行按 4 张目标执行,最终下载 **2 张不同的红熊猫照片**(人工视觉核对均相关);因两个 CDN 连接被重置(ECONNRESET),数量未达 4 张。
> 单独的人类标注环节未完成:本文的"人工核对"由编码 Agent 逐张看图完成,不等同于独立人类标注。详见第 15、17 节。

- 版本:3.4.0(数据库 schema v7)
- 测试:npm test → **90 / 90 通过**(0 fail / 0 cancelled / 0 skipped)
- 权威真实运行任务:task_7a7fc40c-5db(保留本机数据库,可在 #/tasks/task_7a7fc40c-5db 查看)
- 原始运行数据:docs/e2e-3.4-real.json;历史尝试:docs/e2e-3.4-run2.json、run3、run5、run6
- 界面截图:screenshots/task-activity-3.4.png

---

## 1. 生产环境 AI Agent 启动条件与验证结果

### 根因

services/nl-task-service.mjs 原判断:

    const agentWanted = o.agent !== false && o.useAI !== false &&
      !!(this.providers && this.providers.status().configured) && !this.searchFn

server.mjs 初始化 NLTaskService 时注入了旧版搜索函数:

    searchFn: function (id, q, limit, ctx) { return searchOne(id, q, limit, ctx) }

于是生产路径 !this.searchFn === false,即使 DeepSeek 已配置,AI Search Agent 也被静默关闭,任务退回规则搜索。
而独立测试通常不传 searchFn,所以测试里 Agent 正常,生产环境不运行。

### 修复

- 删除 !this.searchFn 条件;agentWanted 仅取决于用户开关、AI Provider 是否真的配置/启用。
- 旧搜索函数只作为 finder 的**降级来源**,不再影响 Agent 启动。
- 启动决策统一收敛到 NLTaskService._agentDecision(),原因写入任务 config.agent、活动流和 UI:
  ready / user-disabled-ai / user-disabled-agent / ai-not-configured / ai-no-enabled-provider / ai-error / timeout / invalid-json。
- Agent 使用独立工具接口 tools.search(mode, engine, query, limit)、tools.inspect(url),不与旧搜索函数耦合。

### 验证

新增 tests/server-agent-init.test.mjs:启动**真实 server.mjs 进程**(临时数据库、随机端口),通过 HTTP 配置一个本地 mock OpenAI 兼容 Provider,
再调用 POST /api/nl/tasks。断言:

- 创建接口在 3 秒内返回 Task ID(实测 85ms 级);
- mock 模型确实收到 **需求解析** 与 **Search Agent** 两类请求;
- 模型返回的 search Action 被解析,并触发真实 search:start 工具事件;
- 任务 config.agent.enabled === true、fallback === false、runId 已关联;
- ai_runs/ai_steps 保存原始响应、Action JSON、工具输入/结果;
- 没有出现 nl:fallback。

结果:**通过**。该测试在每次 npm test 中运行。

---

## 2. 新任务生命周期与后台执行流程

### 创建

POST /api/nl/tasks 默认异步:

1. 校验 prompt;
2. 规则快速解析 + 应用人工覆盖,生成初始条件;
3. **立即创建 task**(stage=intake, status=RUNNING);
4. 创建并关联 AI Run(tasks.run_id);
5. 返回 taskId、task、runId、stage、ai、intent、conditions、queries;
6. 后台流水线继续执行。

实测创建耗时:65–103ms(多次真实运行)。

async:false 保留旧的同步语义(内部/测试/兼容调用);同步模式在没有合格来源时仍返回 422,避免破坏旧契约。

### 后台流水线

intake → intent → agent-planning → search → inspect → refine → source-review → crawl → extract → filter → download → done

失败/特殊终态:no-sources、no-images、review、paused、cancelled、failed、interrupted。

- 任务整体状态与阶段状态分列保存:tasks.status、tasks.stage、tasks.stage_status、stage_started_at、stage_updated_at。
- 每个阶段写入 task:stage 事件,并附阶段中文名、持续时长、上一阶段。
- AI 搜索阶段也有正式 Task ID,因此 AI Usage、Activities、SSE 全部能归属到任务。
- 爬虫结束后若下载队列仍在运行,任务保持 RUNNING/download;下载队列排空后由 TaskService.finalizeDownloads() 统一收尾,消息含"已下载 X 张(目标 N)"。
- 后台异常不会因 HTTP 已返回而丢失:后台 Promise 有 catch,写 task:failed + errorMessage。
- 单任务下载队列按 taskId 统计 active/queued;下载完成或全部失败后触发 onIdle。

### 生命周期操作

- 暂停:AI 阶段由 control.pause() 阻止下一轮模型/搜索/检查;爬虫阶段由 Crawler.pause()。
- 恢复:AI 阶段唤醒等待;爬虫阶段继续;中断任务可恢复或重新执行。
- 取消:AI 阶段标记 cancelled,Agent 在下一次 gate 抛 TASK_CANCELLED;爬虫阶段 cancel;下载队列中未开始的项被清除。
- 删除:删除任务、URL、资源、日志、发现记录、活动记录(下载目录文件不自动删除,保持保守)。
- 重新执行搜索:POST /api/tasks/:id/rerun-search,保留任务与历史活动,生成新的 AI Run。
- 启动恢复:
  - 爬虫阶段(队列已持久化)重置 running URL 后续跑;
  - AI 阶段无法从中间恢复,标记 INTERRUPTED,**保留最后阶段**,等待用户恢复/重跑;
  - 不会把中断任务显示成 COMPLETED。
- 停滞回收:每 30s 检查 status=RUNNING 但没有 runner、也没有 NL worker、且 2 分钟无更新的任务,标记 INTERRUPTED 并写 task:interrupted。

---

## 3. 实时活动事件系统

### 持久化

新增 storage/activity.mjs + 表 task_activities:

    id INTEGER PK AUTOINCREMENT   -- 即全局 eventId,跨重启单调
    task_id, run_id, stage, type, status, message, object_id,
    duration_ms, ok, error, data(JSON), created_at

- EventService.publish 先落库再广播;写入前做敏感字段/值脱敏。
- SSE 帧带 id:;浏览器重连自动携带 Last-Event-ID,服务端从数据库按 id 补发(跨进程重启有效)。
- GET /api/tasks/:id/activities?after=&before=&limit=&order= 支持分页与增量。
- 每任务默认保留最近 4000 条,超过后自动裁剪最旧记录(归档策略;目前是删除而非转入冷表)。
- crawler:stats 是高频心跳,只广播不落库。

### 事件清单(触发位置)

| 分类 | 事件 |
| --- | --- |
| 任务 | task:created(createTask)、task:stage(TaskService.setStage)、task:running(crawler 启动)、task:paused/resumed/cancelling/cancelled/failed/completed、task:interrupted(启动恢复/关机/停滞回收)、task:restarted(rerun)、task:downloading(爬虫结束但下载中)、task:download-summary(下载排空后补最终统计) |
| 自然语言 | nl:task-created、nl:intent、nl:fallback |
| AI | ai:started、ai:run、ai:skipped、ai:request、ai:response、ai:action、ai:decision、ai:search、ai:inspect:start、ai:inspect、ai:tool、ai:finish、ai:error、ai:budget、ai:rerank |
| 搜索工具 | search:start、search:end、search:error(逐引擎,开始/结束独立,不等所有引擎) |
| 来源 | source:discovered、source:candidate(accept/pending/reject + evidence) |
| 爬虫 | crawl:page-discovered/page-fetched/page-failed/page-skipped、crawl:done、crawl:domain-dropped、crawler:stats |
| 图片 | image:discovered/filtered/review/downloaded/duplicate/download-failed |

每条事件包含:eventId、时间、taskId、runId、stage、stageLabel、type、status、message、objectId、durationMs、ok、error、data。

---

## 4. AI 真实输出透明化

ai_runs 新增 prompt_version / prompt_hash / outcome;ai_steps 新增 raw_response / tool_input / tool_result。

每次模型调用保存:

- Provider、model、Task ID、Run ID、stage、round;
- 开始/结束时间、latency、prompt/completion/total tokens、cached;
- 成功/失败、错误;
- 请求摘要(Prompt 版本与哈希、消息数、上下文字符数);
- **模型原始返回**;
- **解析后的完整 Action JSON**;
- **工具输入**和**工具真实返回**;
- 后续决策(下一轮请求前的 candidates/budget)。

原始响应、请求、工具输入/结果在落库前统一脱敏(ApiKey/Bearer/Cookie/token/secret 等)。

真实示例(任务 task_7a7fc40c-5db,run_a47bf478-145):

    {
      "action": "search",
      "searches": [
        { "query": "red panda 高清 照片", "mode": "image", "engines": ["bing","wikimedia","so360"], "reason": "用中文限定词寻找真实摄影照片,过滤插画" },
        { "query": "red panda wildlife photography high resolution", "mode": "image", "engines": ["bing","searx","bing_all"], "reason": "英文摄影关键词,定位高清野生动物照片" },
        { "query": "小熊猫 实拍 高清 图片", "mode": "image", "engines": ["so360","bing"], "reason": "中文实拍关键词,排除插画与cosplay" },
        { "query": "red panda photo site:commons.wikimedia.org", "mode": "web", "engines": ["bing-web","ddg-web"], "reason": "发现维基共享资源中可验证来源的高清照片页面" }
      ],
      "reason": "围绕真实摄影照片进行中英文图片与来源页搜索,优先可验证来源"
    }

工具真实返回(摘要):bing 10 条 / so360 10 条 / bing_all 10 条 / searx 未配置 / wikimedia fetch failed,总候选 42。
第 2 轮模型 finish,逐候选给出 accepted/pending/rejected、理由与证据。完整内容在 /api/tasks/:id/ai-trace 和 docs/e2e-3.4-real.json。

UI:
- 任务详情"实时活动"直接展示事件;
- "AI 输出"折叠区展示最近 Action JSON、模型原始返回、工具输入/结果;
- 事件行"详情"可展开该事件的结构化 data。

---

## 5. 网页检查证据进入最终审核

### 修改前

mapIds()/forcedFinalize() 只把 title/snippet/url 传给 assessEntityEvidence();候选的 inspected 字段只被记录,不参与准入。

### 修改后

- assessEntityEvidence(page, intent) 读取 page.inspected 的标题、描述、正文、标签、图片 alt。
- 规则:
  - 已检查页面标题/正文命中主体 → strong + verified=true;
  - 搜索摘要命中、但已检查页面没有主体 → weak + contradiction=inspected-mismatch;
  - 只在 snippet/URL 命中 → weak + contradiction=snippet-only;
  - 命中排除词 → conflict;
  - 已检查页面出现分类学/cosplay 冲突 → conflict。
- mapIds/accepted 对 strong 才接受,weak 转 pending,conflict 拒绝。
- **新增**:AI 把候选放 pending,但网页检查已 strong+verified 且不是图片直链时,本地复核提升为 accept(理由写入证据),避免"AI 保守 → 全部无来源"。
- 最终 discovery.evidence / inspected / admission 写入 discoveries,诊断表展示证据强度、是否已验证、页面检查标题/HTTP 状态、拒绝原因。
- 检查预算默认 6(不是 0);最终决策前用剩余预算自动检查 AI 拟接受的候选;检查失败/预算不足明确记录,不假装已验证。

测试:tests/evidence-3.4.test.mjs + 原有 entity-3.2,npm test 全过。

---

## 6. 图片搜索候选数据结构

addCandidate() 现在区分:

- 来源网页 pageUrl / 兼容字段 url;
- 图片文件 imageUrl;
- 预览 previewUrl;
- 图片标题/描述/alt/tags/width/height/format;
- 搜索来源 engine/query/mode/rank;
- 页面文本证据 inspected(标题/描述/正文/图片数/链接数/HTTP 状态);
- kind = page | page+image | image-direct。

image-direct(只有图片直链、没有来源页)会被标记并在准入时转 pending,理由"缺少来源网页",不会伪装成已验证页面。

---

## 7. AI 失败/无来源时的降级策略

| 情况 | 行为 |
| --- | --- |
| 用户关闭 AI / 明确选规则 | 规则搜索(用户选择) |
| 未配置 AI / 无启用 Provider | 允许规则降级,记录 nl:fallback 原因 |
| AI 请求失败 / 超时 / 输出非法 | 默认允许降级;若 allowFallback:false 则任务失败 |
| AI 正常完成(done)但没有 accepted/pending | **不降级**,任务进入 no-sources / review |
| AI 达到预算/轮次但已产生结果 | 用已有证据收尾;**不**回退规则搜索 |
| 搜索引擎全部失败 | 记录每个引擎错误;AI 仍运行,按其结果判定 |
| 候选全部被拒绝 | no-sources,不启动爬虫 |
| 候选证据不足 | review(待人工复核),不启动爬虫 |

测试:tests/lifecycle-3.4.test.mjs 覆盖"AI 正常完成但无来源不调用 finder"和"AI 技术故障允许降级";全部通过。

---

## 8. 前端实时活动与卡住问题

任务详情新增:

- 当前阶段 + 已持续时长 + 最后活动时间 + 活动条数 + AI Token/API/缓存;
- 最近活动流(SSE 增量插入,不整页重绘);"加载更早"从数据库分页;刷新后恢复;
- AI 输出(最近 Action JSON/原始返回/工具输入输出);
- 自动跟随最新(可关闭);
- 停滞提示:阶段持续且最后活动超过 60s 时,展示当前阶段、持续时长、最后活动时间,并提示可能在等待 AI/搜索/网页/网络;
  **不使用虚构百分比**;crawler:stats 心跳不进入活动流,避免掩盖停滞;
- 任务操作:暂停/恢复/取消/重试失败项/重新执行搜索/图片库;
- 任务列表显示阶段中文名;
- 证据诊断表展示 strong/weak/conflict、是否 verified、页面检查结果、拒绝理由;
- 图片库默认"只看通过筛选",待复核/被过滤独立筛选;通过/待复核/被过滤统计已改为互斥(不再重复计数)。

截图:screenshots/task-activity-3.4.png(真实任务、SSE 已连接、活动/Token/下载汇总可见)。

前端事件订阅包含 task:* / nl:* / ai:* / search:* / source:* / crawl:* / image:*,并在任务详情按 taskId 过滤;非当前任务只影响列表页。

---

## 9. 暂停、取消、超时、恢复

自动化测试(tests/lifecycle-3.4.test.mjs):

- 异步创建:立即返回 Task ID,后台才调用模型;
- searchFn 注入不阻止 Agent;
- 活动持久化 + 重启后按 eventId 补齐 + before 分页;
- AI 正常完成无来源时不回退;
- AI 技术故障 + 允许降级 → 调用规则搜索并记录 nl:fallback;
- 暂停后不再发起动作,恢复后继续,取消后不再发起;
- 下载超时:45s 兜底,写 image:download-failed 与 download_status=failed,不会无限挂起;
- 后台 Worker 已退出但状态未收尾 → 2 分钟后标记 INTERRUPTED(保留最后阶段)。

限制:取消 AI 阶段时,已经发出的单次模型 HTTP 请求无法强制中断(Provider 客户端没有 AbortSignal 透传),会在请求超时/返回后停止后续动作。

---

## 10. Task ID / AI Run ID / Token 关联

- 任务创建即生成 Task ID;AI Run 在搜索前创建并 linkTask。
- ai_usage 新增 run_id;每次模型调用都写 task_id/run_id/stage/round。
- 缓存命中单独记 cached=1,tokens=0,不计入真实 API 调用;任务级 taskUsage 返回 calls/apiCalls/cachedCalls/byStage。
- Prompt 版本/哈希写入 ai_runs(search-agent/3.4,哈希 1d85db437537e8be)。

权威运行示例(task_7a7fc40c-5db / run_a47bf478-145):

- 意图解析 1 次(缓存命中,0 token);
- Search Agent 2 次真实 API:1939+6270 prompt,213+804 completion;
- rerank 已跳过(AI Agent 模式下不再二次 AI 复核);
- 任务总 usage:3 calls / 2 API / 1 cached / prompt 8209 / completion 1017;
- 所有行 task_id 均非空。

---

## 11. 正式图片库 / 待复核 / 拒绝记录

- assets.statusCounts:
  - passed = 无 filtered_reason 且无 review_flag;
  - review = review_flag=low-confidence;
  - filtered = 有 filtered_reason 且**不是** review;
  三者互斥,sum = total。
- 默认图片库只显示 passed;待复核/被过滤独立筛选。
- 待复核资源保留评分证据、缺失条件、页面检查结果;不下载。
- 拒绝记录保留在 discoveries(status=reject + reasons/evidence),不进入 assets。
- 下载质量过滤(尺寸/格式/体积)会删除刚写入的临时文件,避免"库里没有但磁盘有"。

---

## 12. 修改/新增文件

### 新增

- services/task-stages.mjs
- storage/activity.mjs
- tests/lifecycle-3.4.test.mjs
- tests/evidence-3.4.test.mjs
- tests/server-agent-init.test.mjs
- scripts/e2e-real.mjs(真实端到端驱动)
- scripts/probe-real.mjs / scripts/probe-search.mjs(网络/Provider 探测)
- docs/ACCEPTANCE-3.4.md(本文)
- docs/e2e-3.4-real.json + 历史 run2/3/5/6 JSON
- screenshots/task-activity-3.4.png

### 修改

server.mjs、services/nl-task-service.mjs、services/task-service.mjs、services/event-service.mjs、services/api-routes.mjs、services/download-service.mjs、
storage/db.mjs、storage/tasks.mjs、storage/assets.mjs、storage/ai.mjs、storage/ai-runs.mjs、storage/discoveries.mjs、
ai/search-agent.mjs、ai/providers.mjs、ai/intent.mjs、ai/rerank.mjs、
discovery/entity-evidence.mjs、core/relevance.mjs、core/image-extractor.mjs、
public/ui.js、public/ui.css、public/index.html、README.md、docs/API.md、package.json、
tests/agent-3.3.test.mjs、tests/assets-counts.test.mjs。

---

## 13. 数据库迁移(v7)

storage/db.mjs 迁移 v7 全部使用 ALTER TABLE ADD COLUMN / CREATE TABLE IF NOT EXISTS,兼容旧库,不删历史任务:

- tasks: stage, stage_status, stage_started_at, stage_updated_at, run_id, fallback_reason
- 新表 task_activities + 索引(task_id,id / type / stage / run_id)
- ai_usage: run_id
- ai_steps: tool_input, tool_result, raw_response
- ai_runs: prompt_version, prompt_hash, outcome
- discoveries: image_url, image_meta, evidence, inspected

旧数据库启动后自动迁移;本机库已迁移到 v7。

---

## 14. 自动化测试结果

    > imagehunter@3.4.0 test
    > node --test --test-concurrency=1 "tests/*.test.mjs"

    tests 90
    pass 90
    fail 0
    cancelled 0
    skipped 0
    duration_ms 102505.9

关键新增:
- 真实服务器初始化回归(真实进程 + 真实 HTTP + mock 模型);
- 异步创建/后台模型调用/searchFn 不阻止 Agent;
- 活动持久化/重启补发/分页;
- AI 无来源不回退 / 技术故障降级;
- 暂停/恢复/取消;
- 下载超时、停滞 Worker 回收;
- 网页检查证据 strong/weak/冲突与最终准入。

---

## 15. 真实端到端运行结果(权威运行:attempt 4)

任务:task_7a7fc40c-5db;Provider:deepseek / deepseek-chat;AI Run:run_a47bf478-145。

| 环节 | 结果 |
| --- | --- |
| 创建 | 65ms 返回 Task ID;status=RUNNING |
| 需求解析 | AI/规则完成;intent 命中缓存(0 token) |
| AI Search Agent | 真实调用 2 次模型;2 轮;8 次引擎搜索;3 次网页检查;tokens 8,209+1,017 |
| AI Action | 第 1 轮 search(4 条查询),第 2 轮 finish(3 accepted / 4 pending / 8 rejected + reasons) |
| 搜索工具 | bing/so360/bing_all 各返回 10 条;wikimedia fetch failed;searx 未配置;web 查询因预算用尽未执行 |
| 候选 | 42;本地准入 accept 3 / pending 31 / reject 8;种子 3 |
| 网页检查 | 3 次成功检查;页面标题/正文进入实体证据;2 个来源页因 robots/网络不可用被记录 |
| 爬虫 | 4 个页面抓取成功,1 个 robots 拦截;66 张图片候选,38 张重复,48 张入库 |
| 筛选 | passed 8 / review 40 / filtered 0(互斥统计) |
| 下载 | 2 成功 / 2 失败(ECONNRESET),目标 4 |
| 最终 | COMPLETED / stage=done;活动 338 条;最终消息"通过筛选 8 张,待复核 40 张;已下载 2 张(目标 4)" |

### 最终下载的图片

| 文件 | 尺寸 | 来源页 | 视觉判断 |
| --- | --- | --- | --- |
| downloads/crawl/task_7a7fc40c-5db/d-red-panda-1.webp_cb31f81d43.webp | 1333×750 | https://www.wildlifenomads.com/blog/red-pandas-rare-earth-mining-myanmar/ | 红熊猫,相关 |
| downloads/crawl/task_7a7fc40c-5db/1280px-Two_Red_Panda_Cubs_in_the_Tree_01.jpg resize=300%2C300&ssl=1&zoom=3_e9c122439c.webp | 840×840 | https://www.envirolink.org/2026/11/30/red-pandas-in-myanmars-kachin-state-face-hunting-and-thin-protection-amid-war/ | 两只红熊猫幼崽,相关 |

失败下载:同一来源的 2 个 WordPress CDN 变体,均 read ECONNRESET;image:download-failed 已记录,asset download_status=failed。

### 历史尝试(用于证明修复有效,不是验收结果)

| 尝试 | 结果 | 暴露的问题 |
| --- | --- | --- |
| 2 | 下载 3 张,但都是同一张红熊猫图的 3 个分辨率 | 响应式变体未合并 + 下载未做 pHash 去重 → 已修复(responsiveImageKey / 下载 pHash 近重复拦截) |
| 3 | AI 正常 finish,0 下载 | 第二次 AI rerank 把 4 个 accepted 降成 1 个 seed;Squarespace CDN ECONNRESET → 已改为 AI Agent 模式不再二次 rerank,并归档失败原因 |
| 5 | AI 把 4 个已检查强证据来源放 pending,导致 0 种子 | 已增加"AI pending + 网页检查 strong/verified → 本地准入提升" |
| 6 | 0 下载 | wallpaperscraft ECONNRESET;Alamy/Graph 来源不可达;说明来源可获取性仍是外部变量 |

所有运行 JSON 已保存;失败并未被当作成功。

---

## 16. 图片相关性人工核对结果(Agent 视觉核对,非独立人类)

对权威运行最终下载的 2 张图片逐张查看(见截图/附件):

- 图片 1:红熊猫特写,主体正确,真实照片,非插画/非 cosplay → **相关**;
- 图片 2:树上两只红熊猫幼崽,主体正确,真实照片 → **相关**;
- 两张内容不同(pHash 去重生效),无同图多分辨率。

指标(以权威运行为准):

| 指标 | 结果 | 说明 |
| --- | --- | --- |
| Image Precision@downloaded | 2/2 = 100% | 下载到的图片全部相关 |
| 唯一图片率 | 2/2 = 100% | 无 pHash 近重复 |
| Image Recall@目标 4 | 2/4 = 50% | 未达到用户要求的 4 张 |
| 最终有效图片率 | 2/4 = 50% | 下载成功且相关 / 目标 |
| 原图获取率 | 2/2 = 100% | 均为较大尺寸,不是缩略图 |
| 网页访问成功率 | 4/5 = 80% | 1 个 robots 拦截 |
| 图片提取成功率 | 48/66 = 72.7% | 38 个重复变体被去重 |
| 下载成功率 | 2/4 = 50% | 2 个 ECONNRESET |
| Source Precision@3 | 2/3 ≈ 67% | mongabay 被 robots 拦截 |
| NDCG@2 | 1.00 | 前 2 个下载均相关 |
| NDCG@4 | ≈0.64 | 按缺失项为非相关计算 |

**重要边界**:这不是独立人类标注。编码 Agent 查看了这两张图并给出判断;没有第三方人工标注数据集,因此验收第 15 条只能算"部分完成"。

---

## 17. 未实现、未测试与仍然存在的限制

1. **独立人类标注未完成**。相关性判断由 Agent 视觉核对,不是外部人类;需要人工复核这两张图与 40 个待复核候选。
2. **真实目标数量未达成**:要求 4 张,实际下载 2 张;两个 CDN 连接被重置。系统如实显示 2/4,没有凑数。
3. **待复核区召回受限**:40 个 review 中包含实际相关的红熊猫图(如 National Geographic 红熊猫),但因缺少 alt/图注被标记低置信。当前不下载待复核,需人工确认。
4. **图片相似度去重依赖下载后的 pHash**;未下载的 passed 资源之间仍可能同图多尺寸(提取阶段已做响应式变体合并,但不能覆盖所有站点命名)。
5. **下载失败没有代理/镜像回退**:下载走直连;ECONNRESET 只能记录失败,不会换代理或换图源重试。
6. **取消不能中断已发出的单个模型 HTTP 请求**,只能阻止后续动作;Provider 客户端未透传 AbortSignal。
7. **活动归档是裁剪而非冷存**:超过 4000 条/任务会删除最旧记录,没有单独归档表。
8. **搜索来源可用性波动**:Wikimedia 图片引擎多次 fetch failed,SearXNG 未配置;真实运行结果受外部网络影响。
9. **AI 行为有波动**:attempt 5 把已检查的强证据来源全部放 pending;已加入本地提升,但仍可能因模型输出不同导致来源数量变化。
10. **前端未做浏览器自动化回归**:做了 JS 语法检查、API 契约测试和真实截图;没有 Playwright 级交互测试(点击暂停/取消/加载更早)。
11. **UI 任务详情的"实时活动"只保留最近 160 行 DOM**,更早需点"加载更早";这是防卡顿的有意限制。
12. **下载目录清理**:删除任务不会删除已下载文件(避免误删用户数据);需要手动清理。

---

## 18. 验收清单对照

| # | 验收标准 | 状态 |
| --- | --- | --- |
| 1 | 真实服务器路径启动 AI Search Agent | 通过(真实进程回归测试) |
| 2 | 任务创建不等待搜索 | 通过(65–103ms 返回) |
| 3 | 任务启动后立即拿到 Task ID | 通过 |
| 4 | AI 结构化输出可查看 | 通过(Action JSON + 原始返回 + 工具输入/结果) |
| 5 | 每次搜索工具有真实输入/返回 | 通过(search:start/end + ai_steps) |
| 6 | 网页检查实时显示 | 通过(ai:inspect:start/ai:inspect + 证据) |
| 7 | AI 活动页面实时更新 | 通过(SSE + 截图) |
| 8 | 刷新后恢复活动 | 通过(数据库 + 断线补发测试) |
| 9 | 所有 AI 调用关联任务 | 通过(task_id/run_id 全量) |
| 10 | 网页检查证据参与审核 | 通过(verified/weak/mismatch 规则 + 测试) |
| 11 | AI 拒绝候选不静默回退 | 通过(测试 + 真实 attempt 5) |
| 12 | 爬虫只处理准入来源 | 通过(seeds = accepted) |
| 13 | 正式库/待复核分离 | 通过(互斥统计 + 默认 passed) |
| 14 | 真实 AI/搜索/爬取/下载 | 通过(attempt 4,2 张) |
| 15 | 独立人工相关性验证 | 部分:仅 Agent 视觉核对,非独立人类 |

**最终判断**:代码、自动化测试、真实 AI/搜索/爬取/下载链路均已实际执行;但"4 张目标"和"独立人类标注"未完全达成,不能宣称 18 条全部通过。

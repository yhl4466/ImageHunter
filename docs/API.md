# ImageHunter 2.0 API

所有新接口返回统一结构:

```json
{ "ok": true, "data": { } }
{ "ok": false, "error": { "code": "TASK_NOT_FOUND", "message": "任务不存在" } }
```

旧接口(`/api/config`、`/api/search`、`/api/search/stream`、`/api/thumb`、`/api/download`、`/api/reveal`)保持原有返回格式不变。

## 任务

### POST /api/tasks

创建任务。

```json
{
  "name": "某站插画",
  "mode": "site",
  "config": {
    "seedUrls": ["https://example.com/gallery/"],
    "allowedDomains": ["example.com"],
    "maxDepth": 3,
    "maxPages": 300,
    "maxImages": 3000,
    "concurrency": 4,
    "perDomainConcurrency": 2,
    "minIntervalMs": 800,
    "maxRetries": 2,
    "pageTimeoutMs": 20000,
    "respectRobots": true,
    "autoDownload": false,
    "useSitemap": true,
    "useBrowserFallback": false,
    "useProxy": false,
    "minWidth": 0,
    "minHeight": 0,
    "maxFileSize": 0,
    "minFileSize": 0,
    "formats": [],
    "noAnimated": false,
    "monitorIntervalMs": 86400000
  },
  "autoStart": false
}
```

`mode` 取值:`site`(单站递归)、`multi`(多站探索)、`monitor`(持续监控)、`search`(多源搜索)。

### 任务接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/tasks?status=&limit=&offset=` | 任务列表 |
| GET | `/api/tasks/:id` | 详情(含实时统计) |
| POST | `/api/tasks/:id/start` | 启动 / 重建爬虫 |
| POST | `/api/tasks/:id/pause` | 暂停(不再发起新请求) |
| POST | `/api/tasks/:id/resume` | 恢复 |
| POST | `/api/tasks/:id/cancel` | 取消 |
| POST | `/api/tasks/:id/retry` | 重置失败/被过滤 URL 并重启 |
| DELETE | `/api/tasks/:id` | 删除任务及其队列、资源、日志 |
| GET | `/api/tasks/:id/stats` | `{status, live, queue, assets, stored}` |
| GET | `/api/tasks/:id/queue` | URL 队列 |
| GET | `/api/tasks/:id/pages` | 已完成页面 |
| GET | `/api/tasks/:id/logs` | 日志(支持 level/q/limit/offset) |
| GET | `/api/tasks/:id/tree` | 页面父子关系树 |

## 资源

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/assets` | 资源库查询,返回 `{items,total}` |
| GET | `/api/assets/:id` | 资源详情 |
| GET | `/api/assets/:id/thumb` | 远程缩略图(服务端代理,带 SSRF 校验) |
| GET | `/api/assets/:id/file` | 已下载文件 |
| DELETE | `/api/assets/:id` | 删除记录 |
| POST | `/api/assets/batch-download` | `{ids:[]}` 或 `{taskId,limit}` |
| POST | `/api/assets/:id/feedback` | 用户反馈 `{relevant:true|false}`,写入 extra.feedback,不自动改评分 |

资源库查询参数:`taskId`、`q`、`minWidth`、`minHeight`、`format`、`domain`、`downloaded`、`minRelevance`、`passedOnly`、`filteredOnly`、`reviewFlag=low-confidence`、`sort=newest|oldest|largest|widest`、`limit`、`offset`。

每张资源额外返回:`relevance`、`quality`、`sourceScore`、`confidence`、`reviewFlag`、`scoreBreakdown`(dimensions/evidence/missing)。

批量下载返回:

```json
{ "ok": 2, "duplicate": 0, "filtered": 0, "failed": 0, "skipped": 0,
  "items": [{ "id": "…", "status": "done", "localPath": "downloads/crawl/…/x.jpg" }] }
```

## 事件流(3.4)

`GET /api/events?taskId=&after=` — SSE。每个事件帧带 `id:`(数据库自增 eventId),浏览器断线重连会自动带
`Last-Event-ID`,服务端从 `task_activities` 表按 id 补发,跨进程重启依然有效。

事件统一字段:`eventId / at / taskId / runId / stage / stageLabel / type / status / message / objectId / durationMs / ok / error / data`。

事件类型:

- 任务生命周期:`task:created`、`task:stage`、`task:running`、`task:paused`、`task:resumed`、`task:cancelling`、`task:completed`、`task:failed`、`task:cancelled`、`task:interrupted`、`task:restarted`、`task:deleted`、`task:monitor-triggered`
- 自然语言:`nl:task-created`、`nl:intent`、`nl:fallback`
- AI:`ai:started`、`ai:run`、`ai:skipped`、`ai:request`、`ai:response`、`ai:action`、`ai:decision`、`ai:search`、`ai:inspect`、`ai:inspect:start`、`ai:tool`、`ai:finish`、`ai:error`、`ai:budget`、`ai:rerank`、`ai:intent`
- 搜索工具:`search:start`、`search:end`、`search:error`(逐引擎,不等所有引擎返回)
- 来源:`source:discovered`、`source:candidate`
- 抓取:`crawl:page-discovered`、`crawl:page-fetched`、`crawl:page-failed`、`crawl:page-skipped`、`crawl:done`、`crawler:stats`、`crawler:sitemap`、`crawl:browser-rendered`、`crawl:browser-failed`、`crawl:proxy-fallback`、`crawl:domain-dropped`
- 图片:`image:discovered`、`image:downloaded`、`image:duplicate`、`image:filtered`、`image:review`

`crawler:stats` 是高频心跳,只广播不落库。

## 系统

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/system/health` | 状态、内存、SSE 客户端、运行任务数 |
| GET | `/api/system/stats` | 资源/任务/URL 汇总、来源站点 |
| GET | `/api/system/config` | 旧设置 + 采集默认值 + 图源清单 |

## 自然语言任务(3.0)

### POST /api/nl/parse

只解析不建任务,用于前端预览与人工修正。

```json
{ "prompt": "找 20 张伊蕾娜的 4K 插画,只要 PNG,不要黑白的", "useAI": true }
```

返回:

```json
{
  "intent": {
    "subject": "伊蕾娜", "keywords": ["伊蕾娜","elaina","魔女之旅"],
    "exclude": ["黑白"], "styles": ["illustration"], "mediaType": "illustration",
    "minWidth": 1920, "minHeight": 1080, "formats": ["PNG"],
    "language": "zh", "maxImages": 12, "quality": "high", "relevanceThreshold": 0.4,
    "subjectTerms": ["伊蕾娜","elaina"],
    "matchTerms": ["伊蕾娜","elaina","魔女之旅","witch"],
    "excludeTerms": ["黑白"], "source": "ai", "confidence": 0.8
  },
  "queries": [{ "q": "伊蕾娜", "lang": "zh", "kind": "subject" }],
  "meta": { "source": "ai", "provider": { "id": "ai_x", "model": "xxx" }, "cached": false, "latencyMs": 820, "warnings": [] },
  "aiAvailable": true
}
```

### POST /api/nl/tasks(3.4 异步)

默认异步:校验请求 → 立即创建任务 → 关联 AI Run → 后台执行需求解析/AI 搜索/来源审核/爬虫。
接口在 100ms 级返回,不再等待整个搜索流程。请求:

```json
{
  "prompt": "red panda photo",
  "useAI": false,
  "autoStart": true,
  "overrides": {
    "maxImages": 6, "maxPages": 12, "maxSeeds": 4, "perQuery": 4,
    "engines": ["bing", "wikimedia"],
    "intent": { "subject": "red panda", "keywords": ["red panda"], "relevanceThreshold": 0.35 }
  }
}
```

异步返回:

```json
{
  "async": true,
  "taskId": "task_xxx",
  "runId": "run_xxx",
  "task": { "status": "RUNNING", "stage": "intake", "stageLabel": "需求解析" },
  "stage": "intake", "stageLabel": "需求解析", "status": "RUNNING",
  "ai": { "configured": true, "agentEnabled": true, "agentReason": "ready", "provider": { "model": "..." } },
  "intent": {}, "conditions": {}, "queries": []
}
```

`async:false` 时保留旧的同步语义,返回 `{task,intent,queries,discovery,meta}`;没有合格来源时返回 **422**,
`error.details.failure` 指明失败阶段(没有候选 / 引擎全失败 / 全部拒绝 / 证据不足待复核)。

### GET /api/tasks/:id/activities(3.4)

任务活动流,数据库分页。参数:`after`(eventId 游标)、`before`(加载更早)、`limit`(默认 100)、`order=asc|desc`、`type`。

返回 `items[]`(见事件统一字段)、`hasMore`、`nextCursor`、`count`、`stages[]`(每阶段起止)、`stage`、`taskStatus`、`failure`。

### GET /api/tasks/:id/ai-trace(3.4)

返回任务级 AI 轨迹:`usage`(calls/apiCalls/cachedCalls/promptTokens/completionTokens/byStage)、`runs[]`。
每个 run 的 `steps[]` 含:`request`(Prompt 版本/哈希、消息数)、`rawResponse`(模型原始输出)、
`response.action`(解析后的 Action JSON)、`toolInput`、`toolResult`、`promptTokens`、`completionTokens`、`latencyMs`、`cached`、`error`。
`?afterStep=` 可取增量。

### GET /api/nl/tasks/:id/diagnostics(3.4.1)

返回任务级检索诊断。3.4.1 新增:

- `coverage`:真实搜索覆盖报告
  - `totals`:planned/applicable/searched/partial/unsearched/noTools/failed/budgetExhausted/notApplicable
  - `coverageRate`:已搜索或部分覆盖的适用方向比例
  - `directions[]`:每个来源方向的 applicable、status、providers、providersUsed、queries、rawResults、newCandidates、inspects、accepted、rejected、errors、reason
  - `providers[]`:每个 Provider 的真实 queries/ok/failed/rawResults/newCandidates/errors
  - `domains[]`:候选域名聚合
  - `gaps[]`:适用且有工具、但尚未执行的方向
  - `budgetLimited[]`:因预算/轮次未执行的方向
- `aiFunnel`:AI → 本地 → 最终漏斗(rawResults、candidates、aiAccepted/aiPending/aiRejected/aiUnmentioned、localAccepted/localPending/localRejected、localPromoted/localDowngraded、finalSeeds)
- `candidates[]`:每个候选新增 `aiDecision`、`aiReason`、`aiEvidence`、`localDecision`、`finalStatus`、`decisionTrace[]`

覆盖状态只来自真实 search 工具调用;零结果记录为 `searched` 但 accepted=0;没有可用工具记录为 `no-tools`,不能算已覆盖。

### POST /api/tasks/:id/rerun-search(3.4)

重新执行 AI 搜索阶段(保留任务、历史活动与已有图片),生成新的 AI Run。任务必须不在运行中。

### 任务操作(3.4)

`POST /api/tasks/:id/{start|pause|resume|cancel|retry}` 统一处理:AI 搜索阶段由 NL 服务控制
(暂停后不再发起新的模型/搜索动作,取消后立即停止),爬虫阶段由 TaskService 控制。
`GET /api/tasks/:id` 额外返回 `stage / stageStatus / stageStartedAt / stageUpdatedAt / runId / fallbackReason / activity / actions`。

### GET /api/nl/tasks/:id/sources

返回该任务发现的来源:`{items:[{id,domain,url,kind,score,reason,createdAt}]}`。

### 浏览器与退出(3.4.2)

- `GET /api/system/browser`:当前浏览器状态(未运行/启动中/运行中/异常/关闭中)、PID、调试端口、Profile、活动页面、排队数、最近错误、最大页面数。
- `POST /api/system/browser/close`:关闭 ImageHunter 自己启动的浏览器实例、页面、进程树和临时 Profile,不影响用户自己的 Edge/Chrome。
- `GET /api/system/health`:新增 `browser` 字段。
- `GET /api/system/config`:新增 `browser` 状态和 `crawler.useBrowserFallback / maxBrowserRenders / browserMaxPages / browserWaitMs / browserVisible / browserStartTimeoutMs / browserIdleMs`。
- `POST /api/config` 接受上述浏览器字段,并立即应用浏览器并发/可见/超时设置。
- `POST /api/system/shutdown`:仅当环境变量 `IH_ALLOW_SHUTDOWN=1` 时启用,用于生命周期测试;执行与 SIGINT/SIGTERM/SIGBREAK 相同的异步清理。
- 默认只有 `IH_VISIBLE=1` 或设置页明确开启时显示浏览器窗口;其他值不会开启可见模式。

## AI Provider(3.0)

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/ai/status` | 当前模式(cloud/local/none)、默认 Provider、用量汇总 |
| GET | `/api/ai/providers` | Provider 列表(不含密钥,只有 hasKey 与 keyHint) |
| POST | `/api/ai/providers` | {name, kind:'cloud'|'local', baseUrl, model, apiKey?, timeoutMs?, temperature?, isDefault?} |
| PATCH | `/api/ai/providers/:id` | 改配置;apiKey 传空字符串表示清除,不传表示保持不变 |
| DELETE | `/api/ai/providers/:id` | 删除;若删的是默认,自动选一个启用的作为默认 |
| POST | `/api/ai/providers/:id/test` | 连接测试(先探 /models,失败再试一次极小 chat) |
| POST | `/api/ai/providers/:id/default` | 设为默认 |
| GET | `/api/ai/usage` | {calls, apiCalls, cachedCalls, okCalls, failedCalls, promptTokens, completionTokens, byProvider} |

安全说明:API Key 用 AES-256-GCM 加密后存 SQLite,密钥在 `data/.ai-secret`(可用 `IH_SECRET_FILE` 覆盖);任何接口与日志都不返回明文。

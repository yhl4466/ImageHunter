# ImageHunter 3.0 架构与迁移说明

## 1. 2.0 现状(升级前)

2.0 已具备:多源图源搜索(19 个适配器)、URL Frontier(六态 + SQLite)、HTTP Fetcher(SSRF/重定向复检/限流/重试/代理)、robots、容错 HTML 解析、图片提取、SHA-256 + pHash、任务生命周期、SSE、任务中心前端、46→37 项测试。
缺口:任务创建必须由用户提供 URL;来源需要人工寻找;没有需求理解、来源发现、相关性筛选与 AI 接入。

## 2. 3.0 设计原则

1. **爬虫内核不动**:抓取、解析、下载、去重仍然走 2.0 的 `core/` 与 `services/task-service`。
2. **新能力以服务层插入**:新增 `ai/` 与 `discovery/`,通过 `NLTaskService` 编排,最终仍调用 `TaskService.createTask/start`。
3. **只增列不删库**:迁移 v3 只加表/加列,旧任务、旧资源、旧配置全部保留。
4. **AI 可替换、可缺席**:业务代码只依赖 `AIProviderManager.chat()`;没有 Provider 时全链路自动走规则路径。

## 3. 模块职责

| 模块 | 职责 | 依赖 |
| --- | --- | --- |
| `ai/client.mjs` | OpenAI 兼容 Chat Completions:超时、重试、JSON 模式、错误清洗 | 无 |
| `ai/providers.mjs` | Provider CRUD、默认选择、缓存、用量记录、连接测试 | `storage/ai.mjs` |
| `ai/intent-rules.mjs` | 规则解析:主体/数量/分辨率/格式/排除/风格/语言/年份、矛盾检测 | 无 |
| `ai/intent.mjs` | AI 解析、JSON 校验、与规则结果合并、降级 | `ai/client`、`ai/intent-rules` |
| `ai/expand.mjs` | 同义词、多语言检索式、评分词表(`subjectTerms/matchTerms/excludeTerms`) | 无 |
| `discovery/source-finder.mjs` | 调图源搜索、按域名聚合打分、产出种子 URL;`searchFn` 可注入 | `engines.mjs` |
| `services/nl-task-service.mjs` | 编排:parse → expand → find → createTask → start;持久化来源 | 上述 + `TaskService` |
| `core/relevance.mjs` | 五维规则评分与可解释理由 | 无 |
| `storage/ai.mjs` | Provider 配置(密钥加密)、用量、缓存 | `storage/secret.mjs` |
| `storage/discoveries.mjs` | 来源发现记录 | SQLite |
| `services/task-service.mjs` | 新增:intent 评分钩子、下载上限闸门 | `core/relevance` |

## 4. 数据流

```
POST /api/nl/tasks {prompt, overrides}
  └─ NLTaskService.create
       ├─ IntentService.parse → intent{subject,keywords,exclude,styles,mediaType,minW/H,formats,maxImages,threshold}
       │     └─ 有 Provider:chat(JSON) → validate → merge(rules) ;失败:rules + warning
       ├─ expandQueries → 3~6 条 {q,lang,kind}
       ├─ buildMatchTerms → subjectTerms/matchTerms/excludeTerms(中英同义词)
       ├─ findSources(queries) → [{domain,score,seeds}] → 种子 URL
       ├─ buildCrawlConfig(intent, discovery, overrides) → 任务配置(白名单/预算/尺寸/格式/downloadLimit/domainScores)
       ├─ TaskService.createTask(mode='auto', intent, prompt)
       ├─ discoveries.insert × N
       └─ TaskService.start
             └─ Crawler(onImage) → Relevance.scoreAsset → assets.upsert
                    ├─ pass → onDownload(受 downloadLimit 约束) → DownloadService
                    └─ fail → filtered_reason 入库 + `image:filtered` 事件
```

## 5. 数据库变更(v3)

新增表:

| 表 | 用途 | 关键列 |
| --- | --- | --- |
| `ai_providers` | 模型配置 | id, kind(cloud/local), base_url, model, api_key_enc, is_default, last_status |
| `ai_usage` | 调用统计 | provider_id, purpose, ok, prompt_tokens, completion_tokens, latency_ms |
| `ai_cache` | 需求解析缓存 | key(sha256), value, expires_at |
| `discoveries` | 来源发现 | task_id, domain, url, kind, score, reason |

新增列:

- `tasks.prompt`(原始需求)、`tasks.intent`(结构化 JSON)
- `assets.relevance`、`quality`、`source_score`、`intent_match`、`filtered_reason`

迁移策略:`migrate()` 顺序执行 v1→v3;`ALTER TABLE ADD COLUMN` 保留既有行;新表 `CREATE TABLE` 可重复执行;外键 `task_id` 级联删除。

## 6. API 增量

见 [API.md](API.md):`/api/nl/*` 与 `/api/ai/*`。旧接口路径与返回结构未改动,「/api/tasks」仅在任务对象上新增 `prompt/intent` 字段(向后兼容)。

## 7. 安全边界

- 只有用户输入进入模型;网页正文不进入提示,避免提示注入。
- Provider 密钥 AES-256-GCM 加密,密钥文件 0600;接口返回 `hasKey/keyHint`,日志不含密钥。
- 来源发现得到的 URL 仍走完整 SSRF 校验与 robots 检查;下载仍走真实类型校验与路径穿越防护。
- `ai_cache` 只缓存解析结果,不含密钥与原始网页内容。

## 8. 扩展点

- 新增模型厂商:实现一个返回 `{ok,text,usage}` 的调用函数,在 `providers._pick/chat` 分支接入即可。
- 新增搜索来源:在 `engines.mjs` 注册适配器,`SourceFinder` 自动可用。
- 新增评分维度:`core/relevance.mjs` 返回对象加字段,`assets` 加列(迁移 v4)。

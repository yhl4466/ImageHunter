# ImageHunter 2.0 — Phase 0 源码审查报告与实施计划

> 审查对象:`C:\lzj\DSwork\image_hunter`(commit be18b16),审查方式:逐文件读源码,不以 README 为准。
> 审查时间:2026-12-02

## 1. 现状事实(以源码为准)

### 1.1 工程形态
- 无 `package.json`,**零依赖**,纯 ESM(`.mjs`),Node 24.19.0 运行,`start_server.bat` 直接 `node server.mjs`,端口 `process.env.PORT || 8787`,只监听 127.0.0.1。
- 无测试、无 lint、无数据库、无任务概念。`downloads/` 与 `screenshots/` 只有样例产物。

### 1.2 模块清单与实际职责
| 文件 | 行数 | 实际实现 | 缺口 |
|---|---|---|---|
| server.mjs | 417 | HTTP 服务 + 6 个路由 + 静态托管 + 下载 | 路由手写 if 链;无统一响应/错误码;无参数校验层 |
| engines.mjs | 546 | 19 个图源适配器,统一 `searchOne(id,q,limit,ctx)`;内置直连/代理双通道 | 无速率限制、无 robots、无重试策略(仅个别手写) |
| query.mjs | 119 | 语义组解析 `a|b c`、查询构建、命中打分 | 与爬虫无关,可直接复用 |
| license.mjs | 46 | 许可文本 → pd/cc/unknown/restricted 四档 | 仅文本归一,无证据链 |
| proxy.mjs | 119 | 手写 CONNECT 隧道 + HTTP/1.1 解析 + chunked 解码,12MB 上限 | 无 TLS 证书策略参数;缓冲式,非流式 |
| browser.mjs | 119 | 复用本机 Edge/Chrome,--remote-debugging-port=9333,CDP 执行表达式 | 固定 sleep 3500ms;单例进程;无任务隔离 |
| public/* | 104+387+91 | 搜索框 + SSE 流式卡片 + 设置抽屉 | 无任务中心/资源库/日志页 |

### 1.3 现有 API(必须保持兼容)
- `GET/POST /api/config` — 读写 settings.json(整对象返回)
- `GET /api/search?q=&limit=` — 同步聚合搜索
- `GET /api/search/stream?q=&limit=` — SSE:`start / engine / items / done`
- `GET /api/thumb?u=&r=` — 缩略图代理 + 内存 LRU(500)
- `POST /api/download {query,items[]}` — 批量下载到 `downloads/<query>/`,同目录按 sha256 去重,写 `index.json`
- `POST /api/reveal {path}` — explorer 打开下载目录
- 静态:`/` → public/index.html

### 1.4 已核实的问题(不是猜测)
1. **SSRF 缺口**:
   - `isPrivateIp` 的 IPv6 分支(`server.mjs:62-65`)未处理 IPv4-mapped(`::ffff:127.0.0.1`)与 NAT64(`64:ff9b::/96`),两者都能绕过。
   - `fetchImageDirect`(`:121-128`)使用 `redirect:'follow'`,**重定向每一跳不复检**,可被 302 到内网。
   - `dnsCache` 60s 缓存 + 先解析后连接 = 典型 DNS Rebinding TOCTOU 窗口。
   - 网页抓取目前根本不存在,所以上述检查只服务于"下载图片"一条路径。
2. **无持久化**:队列/任务/资源全在内存或单目录 `index.json`;进程退出即丢;跨目录去重失效。
3. **无递归能力**:只有图源 API 调用,没有任何 HTML 抓取、解析、链接发现代码;`browser.mjs` 仅在 ArtStation 适配器里按需打开详情页,属于"页面取值"而非爬虫内核。
4. **无速率/礼貌控制**:并发写死 4,请求间隔为 0,`engines.mjs` 个别位置有 1.2s 退避,整体不满足 robots/429 退避要求。
5. **无任务语义**:无暂停/恢复/取消/重试/断点,前端进度仅是"已完成的图源数"。
6. **测试为零**:任务书要求的 URL/Parser/递归/DB/下载/安全/E2E 全部缺失。

### 1.5 可复用资产(不重造)
- `engines.mjs` 19 个适配器与 `searchOne` 契约 → 保留为"模式 A 发现入口"。
- `query.mjs` 语义组/打分 → 保留。
- `license.mjs` 分类 → 扩展为 license_status + license_evidence。
- `proxy.mjs` CONNECT 隧道 → 复用为 Fetcher 的代理通道。
- `browser.mjs` CDP → 降级为动态页 fallback,保持接口 `withPage`。
- 既有 6 个 API 路径与返回结构 → 原样保留,新 API 并列。

## 2. 目标架构(渐进落地,不推倒重来)

```
core/            url-utils.mjs  ssrf.mjs  fetcher.mjs  robots.mjs
                 parser.mjs  image-extractor.mjs  frontier.mjs  crawler.mjs
storage/         db.mjs(迁移)  tasks.mjs  urls.mjs  assets.mjs  logs.mjs  sources.mjs
services/        event-service.mjs(SSE hub)  task-service.mjs  crawl-service.mjs
public/          任务中心(S/) + 保留旧搜索页(/search 或 #search 标签)
server.mjs       旧路由原样 + 新 /api/tasks /api/assets /api/system /api/events
tests/           node:test 用例 + 本地 fixture 站点
```

技术选型:
- **零依赖内核**:`node:http/https`、`node:dns`、`node:zlib`、`node:sqlite`(Node 24 内置,`DatabaseSync`)。
- **sharp 仅用于图片 Inspector**(可选依赖,动态 import;缺失时 Inspector 降级为"尺寸/格式未知 + SHA-256 去重",不阻塞爬虫)。
- HTTP 抓取用**自实现 http.request + lookup 固定 IP**,在连接时校验解析结果,消除 TOCTOU 与重定向绕过。

## 3. 分阶段实施计划与验收证据

| 阶段 | 交付 | 验收(必须有实际执行证据) |
|---|---|---|
| P1 爬虫内核 | url-utils / ssrf / fetcher / robots / parser / image-extractor / frontier(内存+可注入存储) / crawler | 本地 fixture 站(3 层链接)递归抓取,发现的页面数>1 且不同页面各出图;深度/域名限制生效;单测转红→绿 |
| P2 持久化与任务 | db.mjs 迁移(tasks/urls/assets/crawl_logs/sources)、task-service 生命周期、队列持久化、重启恢复、崩溃 RUNNING 修复 | 建任务→跑到一半 kill 服务→重启→任务自动续跑并完成;`node --test tests/db.test.mjs` |
| P3 图片分析与资源库 | inspector(sharp)、sha256+pHash、质量筛选、assets API、批量下载 | 同图不同压缩/尺寸 pHash 命中;sha256 精确去重;筛选 API 返回符合条件集合 |
| P4 前端任务中心 | 七页(Dashboard/New Task/Tasks/Explorer/Library/Logs/Settings)+ SSE 实时 | 打包前用真实后端跑通创建→运行→暂停→恢复→完成,截图证据 |
| P5 高级能力 | 多站并行、浏览器 fallback、Sitemap、定时监控、增量采集 | 两站并行互不干扰;24h 规则可创建并触发一次增量 |

## 4. 兼容与迁移约束
- 不删除 `/api/search*`、`/api/thumb`、`/api/download`、`/api/reveal`、`/api/config` 及返回字段。
- `settings.json` 字段只增不改;新增字段带默认值,旧文件可直接读。
- `downloads/` 既有目录与 `index.json` 不覆盖;新下载按任务隔离目录写入。
- 旧前端保留可访问入口,新前端作为主界面。

## 5. 测试策略
- `node:test` + 本地 fixture HTTP 服务(不依赖外网)。
- 每个阶段:先写用例 → 实现 → 跑通;回归跑全量 `npm test`(脚本 `node --test tests/`)。
- 安全用例覆盖:localhost、10/8、169.254.169.254、::1、::ffff:127.0.0.1、NAT64、重定向到内网、超大响应、路径穿越文件名。

## 6. 已知风险
- 目标站点反爬/验证码:按任务书要求**不实现绕过**,失败即记录并重试退避。
- sharp 在部分环境无预编译包:Inspector 降级,phash 置空并在验收报告标注。
- 老 IE 风格前端与 Node 24 无冲突,无需构建链。

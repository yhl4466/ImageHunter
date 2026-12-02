# ImageHunter 2.0 · 自主图片采集工作站

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=node.js&logoColor=white"></a>
  <a href="tests"><img alt="tests" src="https://img.shields.io/badge/tests-37%20passing-brightgreen"></a>
  <a href="storage/db.mjs"><img alt="SQLite" src="https://img.shields.io/badge/storage-SQLite%20WAL-003B57?logo=sqlite&logoColor=white"></a>
  <a href="https://sharp.pixelplumbing.com/"><img alt="sharp" src="https://img.shields.io/badge/image%20inspector-sharp-99CC00"></a>
  <a href="https://github.com/yhl4466/ImageHunter"><img alt="GitHub stars" src="https://img.shields.io/github/stars/yhl4466/ImageHunter?style=flat"></a>
  <a href="https://github.com/yhl4466/ImageHunter/commits/main"><img alt="last commit" src="https://img.shields.io/github/last-commit/yhl4466/ImageHunter"></a>
</p>

从"多源图片搜索器"升级为**主动探索公开网页、递归发现图片、分析资源、管理采集任务**的图片采集系统。
保留原有 19 个图源搜索与下载能力,新增真正的爬虫内核、SQLite 持久化、任务生命周期与任务中心界面。

## 一、它现在能做什么

| 能力 | 说明 |
| --- | --- |
| 多源图片搜索 | 原 19 个图源(Bing / Wikimedia / Openverse / DuckDuckGo / ArtStation / 360 / Wallhaven / Unsplash / Pexels / Flickr / Pixabay / 多家博物馆 API / SearXNG …),SSE 流式返回 |
| 单站递归爬取 | 输入一个 URL,自动解析 HTML、发现内链、按深度/域名/优先级递归抓取,直到达到上限或队列排空 |
| 多站探索 | 多个种子 URL 各自独立队列并行,互不干扰 |
| 持续监控 | monitor 模式任务按 interval 到期自动增量重跑(已抓页面重新检查,已存图片不重复下载) |
| URL Frontier | 待抓 / 进行中 / 完成 / 失败 / 延迟重试 / 被过滤 六态,SQLite 持久化,重启自动恢复 |
| 页面抓取 | HTTP 抓取为默认;超时、重定向复检、gzip/br 解压、GBK 等编码、响应体上限、指数退避、每域名并发与间隔 |
| 浏览器渲染兜底 | HTTP 拿到的内容"稀薄"(几乎没有正文与图片)时,用本机 Edge/Chrome(CDP)渲染后再解析,可识别 JS 动态插入的图片与链接 |
| 代理通道 | 任务级开关:可走旧版设置里的 HTTP 代理(CONNECT 隧道),代理故障自动回退直连 |
| robots.txt | 解析 User-agent / Disallow / Allow / Crawl-delay,默认遵守;并支持 Sitemap 发现 |
| 图片提取 | img / srcset / picture / data-* 懒加载 / poster / og:image / twitter:image / JSON-LD / CSS background-image |
| 图片分析 | SHA-256、格式、宽高、体积、动图帧数、EXIF 是否存在、pHash 感知哈希(sharp) |
| 去重 | SHA-256 精确去重 + pHash 相似检索(汉明距离) |
| 质量筛选 | 最低分辨率、最大/最小体积、允许格式、是否保留动图,下载时自动过滤 |
| 资源库 | 筛选、搜索、缩略图、批量下载、批量删除、来源追溯 |
| 任务中心 | 总览 / 新建任务 / 任务管理 / 网页探索 / 图片库 / 日志 / 设置 + SSE 实时刷新 |
| 安全 | SSRF 防护(含 DNS 重绑定、重定向复检、IPv4-mapped IPv6)、响应体上限、路径穿越防护、SVG 默认拒存、授权状态不虚标 |

## 二、快速开始

要求:Node.js ≥ 22.5(Node 24 已验证)。

```bash
npm install          # 仅安装 sharp(图片分析);缺失时系统自动降级
npm start            # 或 node server.mjs
# 打开 http://127.0.0.1:8787          → 任务中心
#      http://127.0.0.1:8787/search.html → 旧版多源搜索
```

环境变量:

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT» | 8787 | 监听端口(仅绑定 127.0.0.1) |
| `IH_DB» | `data/imagehunter.db» | SQLite 数据库路径 |
| `IH_ALLOW_PRIVATE» | 不设置 | **仅供自动化测试**,允许抓取 127.0.0.1;生产不要开启 |

运行测试:

```bash
npm test             # node --test "tests/*.test.mjs"  —— 37 项
```

## 三、四种工作模式

1. **多源搜索**(旧版页面 `/search.html»):输入关键词,同时查询多个图源,按授权策略过滤后流式展示,可单张/批量下载。
2. **单网站递归**:任务中心 → 新建任务 → 填入 `https://site/gallery/» → 设置深度/页面数/并发 → 创建启动。
3. **多网站探索**:同上,种子 URL 每行一个;每个站点独立域名预算与队列。
4. **持续监控**:模式选"持续监控",在任务配置里给 `monitorIntervalMs»(最小 5 分钟),到期自动增量重跑。

## 四、界面预览

| 总览 | 新建任务 |
| --- | --- |
| ![总览](screenshots/ui-dashboard.png) | ![新建任务](screenshots/ui-new.png) |
| **任务详情** | **图片库** |
| ![任务详情](screenshots/ui-task-detail.png) | ![图片库](screenshots/ui-library.png) |

## 五、架构

```
core/                 爬虫内核(零依赖)
  url-utils.mjs       URL 规范化 / 作用域 / 图片判定
  ssrf.mjs            SSRF 防护 + DNS 连接期锁定
  fetcher.mjs         HTTP 抓取(重定向复检、限流、重试、编码、压缩、代理通道)
  robots.mjs          robots.txt 解析与缓存
  parser.mjs          容错 HTML 解析(图片/链接/元数据/CSS/JSON-LD)
  image-extractor.mjs 图片候选 → 标准资源对象
  discovery.mjs       链接发现与优先级
  sitemap.mjs         robots/Sitemap 发现
  browser-fallback.mjs 内容稀薄时用无头浏览器渲染
  frontier.mjs        URL 队列(可注入持久化)
  crawler.mjs         递归抓取调度器(暂停/恢复/取消/统计)
  inspector.mjs       SHA-256 / 尺寸 / 格式 / pHash
  downloader.mjs      安全下载(真实类型校验、路径穿越防护)
storage/              SQLite(自动初始化 + 版本迁移)
  db.mjs  tasks.mjs  urls.mjs  assets.mjs  logs.mjs  sources.mjs
services/
  event-service.mjs   SSE 事件中心(断线补发)
  task-service.mjs    任务生命周期 + 恢复 + 监控调度
  download-service.mjs 批量下载 + 质量筛选 + 去重
  api-routes.mjs      新 API 路由
public/               前端(无构建):index.html 任务中心 + search.html 旧版搜索
server.mjs            旧接口原样保留 + 挂载新 API
tests/                node:test 用例(37 项)
```

## 六、主要 API

新接口统一返回 `{ ok:true, data }» 或 `{ ok:false, error:{code,message} }»。完整说明见 [docs/API.md](docs/API.md)。

```
POST   /api/tasks                     创建任务 {name,mode,config,autoStart}
GET    /api/tasks                     任务列表
GET    /api/tasks/:id                 任务详情(含实时统计)
POST   /api/tasks/:id/start|pause|resume|cancel|retry
DELETE /api/tasks/:id
GET    /api/tasks/:id/stats           队列/资源/实时快照
GET    /api/tasks/:id/queue|pages|logs|tree
GET    /api/assets                    资源库(筛选/搜索/排序/分页)
GET    /api/assets/:id|:id/thumb|:id/file
DELETE /api/assets/:id
POST   /api/assets/batch-download     {ids:[]} 或 {taskId,limit}
GET    /api/events?taskId=            SSE 事件流
GET    /api/system/health|stats|config
```

旧接口(保持不变):`/api/config»、`/api/search»、`/api/search/stream»、`/api/thumb»、`/api/download»、`/api/reveal»。

## 七、数据保存位置

| 内容 | 位置 |
| --- | --- |
| 数据库 | `data/imagehunter.db»(WAL,自动迁移) |
| 采集下载 | `downloads/crawl/<taskId>/» |
| 搜索下载 | `downloads/<关键词>/ + index.json»(旧版行为不变) |
| 设置 | `settings.json» |

图片文件与数据库分离:库里只存路径与元数据。

## 八、安全说明

- 只允许 http/https;拒绝 localhost、内网段、链路本地、组播、IPv4-mapped IPv6、NAT64 内嵌地址。
- DNS 解析结果在**连接时**再次校验(lookup 锁定),避免 DNS 重绑定;每次重定向重新校验目标;代理模式下同样先校验目标地址。
- 响应体有上限,解压后另有上限,防压缩炸弹。
- 下载内容按文件头判断真实类型,不以 Content-Type 为准;文件名做路径穿越防护;SVG 默认不落盘。
- 授权状态默认 `unknown»,不把搜索引擎的筛选条件当成已核实许可;来源页与发现时间可追溯。
- 不实现登录绕过、验证码破解、付费墙绕过。

## 九、已知限制

- 浏览器渲染按"内容稀薄"触发,不保证覆盖所有 JS 站点(例如需要登录或复杂交互的页面)。
- pHash 依赖 sharp;未安装时降级为 SHA-256 去重 + 基础尺寸嗅探。
- 监控调度基于轮询(30 秒检查一次),不是精确 cron。
- 跨域抓取默认关闭,只在显式允许的域名内探索。
- 代理是任务级开关,不会自动对所有任务生效。

## 十、常见问题

**抓不到图片?** 先看任务日志:可能是 JS 渲染站点(打开"JS 渲染兜底")、robots 禁止、或超出 maxPages。

**任务一直"待抓"?** 检查域名是否在允许列表、robots 是否禁止、以及是否达到 maxPages。

**重启后任务没继续?** 服务启动会自动恢复 RUNNING/QUEUED 任务,PAUSED 任务保持暂停;崩溃遗留的 running URL 会退回 pending。

**代理怎么用?** 旧版设置里填好代理地址;新建任务时"网络通道"选"走代理",该任务才走代理,失败会自动回退直连。

## 十一、文档

- [API 说明](docs/API.md)
- [验收报告](docs/ACCEPTANCE.md)
- [Phase 0 审查与实施计划](docs/REVIEW-AND-PLAN.md)

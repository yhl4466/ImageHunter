# ImageHunter 2.0 API

所有新接口返回统一结构:

```json
{ "ok": true, "data": { } }
{ "ok": false, "error": { "code": "TASK_NOT_FOUND", "message": "任务不存在" } }
```

旧接口(`/api/config»、`/api/search»、`/api/search/stream»、`/api/thumb»、`/api/download»、`/api/reveal»)保持原有返回格式不变。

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

`mode» 取值:`site»(单站递归)、`multi»(多站探索)、`monitor»(持续监控)、`search»(多源搜索)。

### 任务接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/tasks?status=&limit=&offset=» | 任务列表 |
| GET | `/api/tasks/:id» | 详情(含实时统计) |
| POST | `/api/tasks/:id/start» | 启动 / 重建爬虫 |
| POST | `/api/tasks/:id/pause» | 暂停(不再发起新请求) |
| POST | `/api/tasks/:id/resume» | 恢复 |
| POST | `/api/tasks/:id/cancel» | 取消 |
| POST | `/api/tasks/:id/retry» | 重置失败/被过滤 URL 并重启 |
| DELETE | `/api/tasks/:id» | 删除任务及其队列、资源、日志 |
| GET | `/api/tasks/:id/stats» | `{status, live, queue, assets, stored}» |
| GET | `/api/tasks/:id/queue» | URL 队列 |
| GET | `/api/tasks/:id/pages» | 已完成页面 |
| GET | `/api/tasks/:id/logs» | 日志(支持 level/q/limit/offset) |
| GET | `/api/tasks/:id/tree» | 页面父子关系树 |

## 资源

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/assets» | 资源库查询,返回 `{items,total}» |
| GET | `/api/assets/:id» | 资源详情 |
| GET | `/api/assets/:id/thumb» | 远程缩略图(服务端代理,带 SSRF 校验) |
| GET | `/api/assets/:id/file» | 已下载文件 |
| DELETE | `/api/assets/:id» | 删除记录 |
| POST | `/api/assets/batch-download» | `{ids:[]}» 或 `{taskId,limit}» |

资源库查询参数:`taskId»、`q»、`minWidth»、`minHeight»、`format»、`domain»、`downloaded»、`sort=newest|oldest|largest|widest»、`limit»、`offset»。

批量下载返回:

```json
{ "ok": 2, "duplicate": 0, "filtered": 0, "failed": 0, "skipped": 0,
  "items": [{ "id": "…", "status": "done", "localPath": "downloads/crawl/…/x.jpg" }] }
```

## 事件流

`GET /api/events?taskId=» — SSE,支持 `Last-Event-ID» 补发最近 100 条。

事件类型:

- 任务:`task:created»、`task:running»、`task:paused»、`task:resumed»、`task:completed»、`task:failed»、`task:cancelled»、`task:deleted»、`task:monitor-triggered»
- 抓取:`crawl:page-discovered»、`crawl:page-fetched»、`crawl:page-failed»、`crawl:done»、`crawler:stats»、`crawler:sitemap»、`crawl:browser-rendered»、`crawl:browser-failed»、`crawl:proxy-fallback»
- 图片:`image:discovered»、`image:downloaded»、`image:duplicate»、`image:filtered»

## 系统

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/system/health» | 状态、内存、SSE 客户端、运行任务数 |
| GET | `/api/system/stats» | 资源/任务/URL 汇总、来源站点 |
| GET | `/api/system/config» | 旧设置 + 采集默认值 + 图源清单 |

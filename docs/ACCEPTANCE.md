# ImageHunter 2.0 开发验收报告

生成时间:2026-12-02 · 环境:Node v24.19.0 / Windows / 本地 SQLite(WAL) / 本机 Edge(CDP)

## 一、总表

| 项目 | 状态 | 依据 |
| --- | --- | --- |
| 现有功能兼容 | PASS | 旧 6 个接口原样保留;\`/api/search?q=cat\` 实测返回多引擎结果;\`/search.html\` 旧界面可用 |
| 递归爬虫 | PASS | 夹具站与真实站 books.toscrape.com:4 个不同页面、42 张图;\`tests/crawl.test.mjs\` |
| URL Frontier | PASS | 六态队列、去重、优先级、退避重试、持久化;\`tests/crawl.test.mjs\`、\`tests/task.test.mjs\` |
| 图片提取 | PASS | img/srcset/picture/data-*/poster/og/twitter/JSON-LD/CSS 八类来源;\`tests/parser.test.mjs\` |
| 图片分析 | PASS | 实测 318×395 JPEG,sha256 与 phash 入库;\`tests/image.test.mjs\` |
| 图片去重 | PASS | SHA-256 精确去重;同图缩放 pHash 汉明距离 ≤6、异图 >10;\`tests/image.test.mjs\` |
| SQLite 持久化 | PASS | 迁移 v1→v2、索引、外键、级联删除;\`tests/task.test.mjs\` |
| 任务暂停恢复 | PASS | 运行中暂停→不再发起新请求→恢复→完成;\`tests/task.test.mjs\` |
| 服务重启恢复 | PASS | 模拟崩溃后重启,自动重置 running URL 并续跑至完成;\`tests/task.test.mjs\` |
| 前端任务中心 | PASS | 7 个页面全部对接真实 API,截图 \`screenshots/ui-*.png\` |
| SSE 实时更新 | PASS | \`curl /api/events\` 实测收到 task:*/crawl:*/crawler:stats |
| SSRF 防护 | PASS | localhost/10.x/169.254.169.254/::1/::ffff:127.0.0.1/NAT64/重定向复检/代理模式;\`tests/url-ssrf.test.mjs\`、\`tests/fetcher.test.mjs\`、\`tests/proxy.test.mjs\` |
| 自动化测试 | PASS | \`npm test\`:**37 项通过 / 0 失败** |
| 端到端测试 | PASS | 真实服务 + 夹具站:建任务→启动→完成→资源→下载→删除;\`tests/api.test.mjs\` |
| Sitemap 发现 | PASS | robots 声明 + sitemap 索引解析,外域过滤;\`tests/phase5.test.mjs\` |
| 持续监控 | PASS | monitor 任务到期后重置页面并增量重跑;\`tests/phase5.test.mjs\` |
| 浏览器渲染兜底 | PASS | JS 注入图片的页面:静态 0 图,开启兜底后渲染出动态图片;\`tests/browser.test.mjs\` |
| 代理通道 | PASS | 自建 CONNECT 代理实测抓取成功、重定向复检、拒绝内网目标;\`tests/proxy.test.mjs\` |
| 多网站探索 | PASS(结构已就绪) | 多 seed + 每域名队列/预算独立;未做两站大规模并行压测 |

## 二、证据

### 2.1 自动化测试
\`\`\`
node --test "tests/*.test.mjs"
ℹ tests 37
ℹ pass 37
ℹ fail 0
\`\`\`

### 2.2 真实站点抓取(最终代码验证)
\`\`\`
任务 final-check(https://books.toscrape.com/,maxDepth=1,maxPages=3)
→ status=COMPLETED,pagesFetched=4,imagesDiscovered=42,stopReason=max-pages
→ 4 个页面分别来自:首页、/catalogue/page-2.html、图书详情页、分类页
\`\`\`

### 2.3 前端
截图:\`ui-dashboard.png\`、\`ui-new.png\`、\`ui-task-detail.png\`、\`ui-library.png\`。
界面所有数字来自 \`/api/system/stats\`、\`/api/tasks\`、\`/api/assets\`、\`/api/tasks/:id/*\`,无写死数据。

### 2.4 本轮修复的真实缺陷
- \`proxy.mjs\` 存在 TDZ 缺陷:HTTP(非 TLS)目标的 \`send()\` 在 \`let sent\` 初始化前被调用,导致旧版"代理抓非 https 站点"直接崩溃。已调整声明顺序,并用自建 CONNECT 代理回归测试。
- 爬虫任务结束返回的是初始统计对象而非 \`snapshot()\`,导致落库的 \`pagesDiscovered\` 恒为 0。已改为返回快照。

## 三、已知限制(不虚报)

1. **浏览器兜底按"内容稀薄"触发**:登录态、强交互、反自动化站点仍可能失败,失败会记录 \`crawl:browser-failed\` 并降级为静态 HTML。
2. **监控调度为轮询**:每 30 秒扫一次到期任务,不是精确 cron;最小间隔 5 分钟。
3. **跨域探索默认关闭**:只在 allowedDomains 内抓取,需显式放开。
4. **pHash 依赖 sharp**:未安装时降级为 SHA-256 + 基础尺寸嗅探,\`assets.phash\` 为空。
5. **多站并行未做压力测试**:结构支持,无大规模并发实测数据。
6. **代理为任务级开关**:不会自动作用于所有任务;失败时回退直连并记录 \`crawl:proxy-fallback\`。

## 四、下一步建议

- 浏览器兜底增加"渲染后内容仍稀薄"的重试与选择器配置。
- 监控改为精确调度(系统计划任务或时间轮)。
- 资源库增加相似图分组视图(pHash 已有,差一个 UI 聚合)。
- 多站并发压测与每域名自适应速率。

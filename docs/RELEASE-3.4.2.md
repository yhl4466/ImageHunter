# ImageHunter 3.4.2 产品化收尾报告

## 1. 检查结论

本次基于 `d0f1e12` 之后的工作区完成产品化收尾,没有替换项目、没有删除用户任务/图片、没有改动已验证的搜索准入和相关性权重。

- 版本:3.4.2
- 数据库 schema:v8(本版无新迁移;旧库兼容)
- 自动化测试:125 / 125 通过
- Windows 实际验证:通过(浏览器 0 残留、临时 Profile 0 残留)
- 交付文档:本文件、README.md、docs/API.md

## 2. 浏览器异常窗口的真实原因

在修改前做了一次只读进程审计:

- 系统中共有 13 个用户自己的 Edge/Chrome 进程,未做任何处理;
- ImageHunter 自己留下了 **2 个 headless Edge 根实例**:
  - PID 37412,调试端口 8299,Profile imagehunter-browser-12908-8299;
  - PID 5940,调试端口 8620,Profile imagehunter-browser-12908-8620;
- 两个根实例合计 16 个 msedge 子进程;
- 父进程为同一 ImageHunter server PID 12908;
- 临时目录有 **20 个 imagehunter-browser-* Profile** 残留。

真实原因不是 Edge 本身“多开了很多浏览器”,而是旧 browser.mjs 的生命周期缺陷:

1. `ensureBrowser()` 没有初始化锁;并发调用可能同时看到“未启动”,各自 spawn 浏览器。
2. 健康检查失败后旧实例的 exit 回调可能在新实例启动后执行,把新实例的 `proc` 清空,下一次又启动一个。
3. `withPage()` 在 finally 里只发送 `/json/close` 请求,没有等待完成,也没有检查 Target 是否真的消失。
4. `closeBrowser()` 同步执行、只杀当前 `proc.pid`、立刻删 Profile;没有关闭页面 Target、没有等待进程退出。
5. server shutdown 在关闭任务前就调用浏览器清理;没有停止 HTTP 监听、没有等待 AI/爬虫/下载收尾。
6. 可见模式使用 `!process.env.IH_VISIBLE` 判断,导致 `IH_VISIBLE=0` 或 `false` 反而打开窗口。

## 3. 浏览器实例管理

新增 `browser-manager.mjs`,`browser.mjs` 保持为兼容导出层。

- 单实例状态机:`stopped / starting / running / error / closing`。
- `startPromise` 合并并发初始化;同一时刻最多一个启动流程。
- 每次启动重新分配调试端口和唯一 Profile:
  `imagehunter-browser-<ownerPid>-<port>`。
- 状态含 ownerPid、浏览器 PID、端口、Profile、活动页面、排队数、最近错误。
- 健康检查通过 `/json/version`;失联时重启。
- 旧进程 exit 回调带实例身份检查,不会清空新实例。
- 新增 `GET /api/system/browser` 和设置页状态展示。
- 新增 `configureBrowser()`:设置页的 maxPages/startTimeout/idleMs/visible 生效。
- 默认无头。只有 `IH_VISIBLE=1` 或设置页明确选择“显示窗口”才可见;`IH_VISIBLE=0/false/其他值` 都不会打开窗口。
- 空闲 60 秒且无页面时自动关闭浏览器,减少长期内存占用。

## 4. 页面生命周期

`withPage()` 现在:

1. 先确保浏览器实例;
2. 通过独立页面队列获取槽位;
3. 创建 Target 并记录 Target ID、任务 ID、创建时间;
4. 连接 CDP,执行导航/等待/表达式;
5. 导航或执行异常也进入 finally;
6. 关闭 Target,轮询 `/json/list` 确认 Target 消失;失败时用 browser CDP `Target.closeTarget` 重试;
7. 关闭 CDP WebSocket 并等待 close;
8. 释放页面槽位;
9. 清理失败写 warning,并通过 `browser:cleanup-failed` 事件上报给任务。

页面并发:

- 独立于 HTTP 并发,默认最大 2 页,可设置 1–8;
- FIFO 等待队列,等待久的先执行;
- 任务取消时 `cancelTaskPages(taskId)` 拒绝排队项并关闭该任务活动页面;
- 其他任务页面不受影响。

## 5. 进程与 Profile 清理

- `closeBrowser()` 是异步幂等操作:
  - 停止新页面和新任务;
  - 等待活动页面操作(最多 3 秒);
  - 关闭全部 page Target;
  - 尝试 `Browser.close`;
  - 等待根进程退出;
  - 仍在则 `taskkill /PID <pid> /T /F` 清理自己的进程树;
  - 关闭所有 CDP WebSocket;
  - 删除临时 Profile(12 次重试,应对 Windows 句柄延迟);
- 关闭前记录根进程的直接子进程 PID;根进程退出后仍存活的 crashpad/renderer 子进程按记录 PID 清理。
- 只使用 **ImageHunter 自己记录的 PID**,从不按 `msedge.exe` / `chrome.exe` 进程名清理。
- 硬退出时保留同步 `exit` 兜底:按记录的 PID 杀树,尽力删除 Profile。
- 下次启动会清理“owner PID 已死”的临时 Profile;不会删除用户浏览器数据。

## 6. 任务与服务退出

- server shutdown 顺序改为:
  1. 停止调度器;
  2. 停止 HTTP 监听和新连接;
  3. 停止 AI 任务,标记仍在执行的 AI 任务为 INTERRUPTED;
  4. 停止爬虫并标记中断;
  5. 清空尚未开始的下载队列;
  6. 等待活动下载/爬虫收尾(有上限);
  7. 关闭浏览器页面、进程树、Profile;
  8. 关闭 SSE;
  9. 关闭数据库;
  10. 退出 Node。
- 总清理上限 15 秒;超时记录原因后强制退出。
- 任务 cancel 现在同时停止 AI 控制、爬虫和下载队列,不会只停一个阶段。
- 支持 SIGINT / SIGTERM / SIGBREAK。
- 新增仅测试环境使用的 `IH_ALLOW_SHUTDOWN=1` HTTP 关闭入口,用于自动化验证同一 shutdown 函数;生产默认不开放。

## 7. Windows 实际测试结果

### 修改前基线

- ImageHunter 浏览器根实例:2
- ImageHunter 浏览器进程:16
- 调试端口:8299、8620
- 临时 Profile:20
- 用户自己的 Edge/Chrome:13(未处理)

### 修改后实际验证

1. **浏览器生命周期测试**:
   - 并发 `ensureBrowser` ×3 → 同一端口、一个实例;
   - 正常页面关闭后 Target 0;
   - 页面执行异常后 Target 0;
   - 页面并发队列 + 任务取消:BROWSER_CANCELLED、队列 0、活动页面 0;
   - `closeBrowser` 后浏览器 PID 消失、Profile 删除;
   - 伪造已死 owner 的临时 Profile 在下次启动被清理。
2. **真实 server 退出测试**:
   - 启动真实 server + 本地 JS 页面任务;
   - 确认浏览器运行且页面活动;
   - 触发同一 shutdown;
   - server 退出、浏览器 PID 消失、Profile 删除。
3. **启动脚本测试**:
   - `start_server.bat` 显示 `ImageHunter v3.4.2`;
   - 无头模式启动;
   - 通过 HTTP shutdown 正常停止;
   - 无浏览器残留。
4. **最终进程审计(125 项测试完成后)**:
   - ImageHunter 浏览器:0
   - 调试端口:0
   - ImageHunter 临时 Profile:0
   - ImageHunter server 进程:0
   - 用户自己的 Edge/Chrome:未受影响。

## 8. 用户界面产品化

- 设置页改成真正的可编辑表单:
  - 浏览器:启用兜底、无头/窗口、最大页面、单任务渲染上限、等待时间、启动超时、关闭实例、状态;
  - 搜索:安全模式、受限来源、代理、代理地址、启用图源;
  - 健康状态:服务/运行时间/任务/浏览器四张卡,技术 JSON 折叠。
- 任务详情:
  - 模式显示中文;
  - 空种子显示“尚未发现正式来源”;
  - 停止原因显示中文,异常显示实际错误;
  - “正式种子/待抓”进入摘要;
  - 浏览器渲染上限显示在限制信息;
  - AI 轨迹和检索诊断折叠进“高级诊断”,默认不淹没普通信息。
- 任务列表:
  - 模式中文;
  - 空状态指向“智能采集/手动建任务”;
  - 操作提示从内部 action 改为“已启动/已暂停/已取消”等中文。
- 版本/文案:
  - 页面标题、侧栏、启动脚本、README 统一 3.4.2;
  - “旧版搜索”改为“快速搜索”;
  - “万能图片搜索”改为“多源图片搜索”;
  - 资源缓存版本更新为 3.4.2。
- 测试性文案:
  - 用户界面没有 Mock/Demo/Fixture/测试任务/假进度/占位数据;
  - “测试连接”是真实产品功能,保留;
  - 开发者测试体系仍在 tests/ 和验收文档中,不进入普通界面。

## 9. README

README 已从“3.0 开发说明”重写为普通用户文档,包含:

- 项目定位与能力边界;
- 环境要求;
- Windows 安装/启动/停止/更新;
- 智能采集、无 AI 模式、AI 配置;
- 浏览器无头模式和高级设置;
- 任务详情和高级诊断;
- 三层图片库;
- 手动 URL 采集;
- 数据与隐私;
- 环境变量;
- 常见问题(启动、端口、AI、来源不足、无合格图片、下载失败、浏览器失败/残留、403/429、任务中断);
- 限制与授权边界;
- 测试与开发文档入口。

不再把内部模块、数据库表名和测试日志作为 README 主线。

## 10. 测试

`npm test` → **125 / 125 通过**,0 fail / 0 cancelled / 0 skipped。

新增:

- tests/browser-lifecycle.test.mjs
- tests/browser-server-shutdown.test.mjs

既有:

- 浏览器 JS 渲染、AI 搜索、搜索覆盖、证据、爬虫、相关性、下载、安全、任务生命周期全部回归;
- 没有删除或弱化高级诊断、待复核、搜索 Provider。

## 11. 数据与迁移

- 本版没有新增数据库迁移;保持 schema v8。
- 新增浏览器设置写入 `settings.json`,旧设置自动补默认值。
- 测试中曾把安全设置改为关闭安全模式/允许受限来源;收尾时已恢复:
  - safeMode: true
  - allowRestricted: false
  - perEngine: 30
  - matchMode: all
- 用户真实任务、图片、数据库未被删除。

## 12. 仍未验证/已知问题

1. **信号注入**:SIGINT/SIGTERM/SIGBREAK 代码路径已实现,但自动化验证是通过同一 shutdown 函数的测试用 HTTP 入口触发;没有在真实交互式控制台注入 Ctrl+C 事件。Windows 控制台 Ctrl+C 仍需人工确认(代码使用同一个 async shutdown)。
2. **极端强杀**:断电、任务管理器强制结束、进程被外部 kill -9 时无法执行异步清理;依赖 PID/Profile 的下次启动兜底,不保证当次 100% 删除临时 Profile。
3. **并发压力**:验证了 1–3 个页面、队列和取消;没有做几十个任务同时渲染的压力测试。默认最大 2 页是为普通电脑保守设置。
4. **Linux/macOS**:Node 服务代码支持,浏览器进程清理只在 Windows 实测;Linux/macOS 未做同等验证。
5. **UI 人工验收**:通过截图和 API 检查;没有独立人类可用性测试,也没有真实用户长时间运行测试。
6. **浏览器残留告警**:极端情况下 Profile 删除失败会记录 warning,不会静默吞掉;下次启动会尝试清理。

## 13. 变更文件

主要修改:

- browser.mjs(兼容导出)
- browser-manager.mjs(新增)
- core/browser-fallback.mjs
- core/crawler.mjs
- services/task-service.mjs
- services/nl-task-service.mjs
- services/download-service.mjs
- services/api-routes.mjs
- server.mjs
- start_server.bat
- public/ui.js
- public/ui.css
- public/index.html
- public/search.html
- package.json
- README.md
- tests/browser-lifecycle.test.mjs(新增)
- tests/browser-server-shutdown.test.mjs(新增)
- docs/API.md(浏览器状态/关闭接口说明)
- screenshots/settings-3.4.2.png
- screenshots/task-detail-3.4.2.png
- docs/RELEASE-3.4.2.md(本文件)

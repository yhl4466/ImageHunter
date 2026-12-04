# ImageHunter 3.0 验收报告

生成时间:2026-12-04 · 环境:Node v24.19.0 / Windows / SQLite WAL

## 一、总表

| 项目 | 状态 | 依据 |
| --- | --- | --- |
| 自然语言解析(规则) | PASS | 主体/数量/4K/1920x1080/PNG/排除词/风格/语言;\`tests/nl-intent.test.mjs\` |
| 自然语言解析(AI) | PASS | 本地模拟 OpenAI 服务返回结构化 JSON,校验后合并;\`tests/nl-intent.test.mjs\` |
| AI 失败降级 | PASS | 非法 JSON、HTTP 401 均降级为规则并带 warning;\`tests/nl-intent.test.mjs\` |
| 查询扩展 | PASS | 中英同义词、多语言检索式、去重;\`tests/nl-intent.test.mjs\` |
| 来源发现 | PASS | 域名聚合/打分/种子输出(可注入 searchFn);真实 Bing 来源 4 个域名 |
| NL→任务自动衔接 | PASS | \`NLTaskService.create\` 建 auto 任务并启动;\`tests/nl-e2e.test.mjs\` |
| 递归抓取(复用 2.0) | PASS | 夹具 3 层页面 + 真实站点(4 页/36 图);\`tests/crawl.test.mjs\`、真实 E2E |
| 规则相关性筛选 | PASS | 命中/排除/阈值/尺寸,过滤原因可解释;\`tests/nl-intent.test.mjs\`、E2E |
| 下载数量约束 | PASS | 用户说"2 张",入库 4 张但下载队列 ≤2;\`tests/nl-e2e.test.mjs\` |
| API Key 加密 | PASS | 库内密文、接口返回 hasKey+末四位、密钥文件独立;\`tests/nl-intent.test.mjs\` |
| Provider 管理 API | PASS | 增删改查/默认/连接测试;\`tests/nl-intent.test.mjs\` + 实机 curl |
| 用量统计 | PASS | 调用 1 次,prompt 42 / completion 88 落库并可查 |
| 前端自然语言入口 | PASS | 默认首页为智能采集,解析预览可改主体/关键词/排除/尺寸/阈值;\`screenshots/ui-create.png\` |
| 前端模型管理 | PASS | 设置页添加/测试/设默认/删除 + 用量;\`screenshots/ui-ai-settings.png\` |
| 任务详情展示理解与来源 | PASS | \`screenshots/ui-nl-task.png\` |
| 2.0 兼容 | PASS | 旧 37 项测试全部通过;旧接口路径与字段未改 |
| 自动化测试总数 | PASS | \`npm test\`:**46 项通过 / 0 失败** |

## 二、关键实测

### 2.1 自动化测试

```
node --test "tests/*.test.mjs"
ℹ tests 46
ℹ pass 46
ℹ fail 0
```

新增覆盖:规则解析、矛盾检测、查询扩展、评分、密钥加密、AI 成功/非法 JSON/401 降级、响应校验、NL 端到端(夹具站)、下载数量约束。

### 2.2 真实网络端到端(无 AI 模式)

```
POST /api/nl/tasks {"prompt":"red panda photo","useAI":false,
                   "overrides":{"maxImages":3,"maxPages":8,"maxSeeds":4,"engines":["bing"]}}
→ sources: alamy.com / bkknews24.com / feng.ifeng.com
→ task_f07e2d43-d29:COMPLETED,pagesFetched=4,imagesDiscovered=36,
   入库 36,下载 21,2.4 MB,stopReason=max-images
```

说明:以上数字来自真实 Bing 结果与真实站点抓取;下载文件在 `downloads/crawl/<taskId>/`。

### 2.3 AI 模式(本地模拟服务)

用 `scripts/mock-ai.mjs` 模拟 OpenAI 兼容服务(`/v1/models` 与 `/v1/chat/completions`):

- 添加 Provider → 测试连接:`{"ok":true,"via":"models"}`
- 同一句需求解析:`source:"ai"`,主体/关键词/阈值采用模型结果,规则结果补漏
- 错误 Key(401)与非法 JSON:自动降级规则,任务照常创建
- 用量:`calls=1,promptTokens=42,completionTokens=88`

### 2.4 限制说明(真实环境)

- `commons.wikimedia.org` 两次返回 **HTTP 429**(站点限流),任务记录失败并继续其他来源;这不是代码缺陷,也没有伪造为成功。
- `artstation.com` 页面在本次网络下请求超时,任务标记失败。
- **未测试真实第三方 API 与真实 Ollama**:环境没有可用 Key/本地模型;两者走的是与模拟服务完全相同的代码路径,请配置后自行点"测试连接"验证。

## 三、未完成 / 已知问题

1. 语义理解:规则模式对隐喻/长句较弱,同义词表有限(约 25 组)。
2. 来源质量:图源搜索返回的详情页可能被站点限流或需要登录,成功率取决于目标站。
3. 来源去重只做到域名+URL 级,没有做站点地图级聚类。
4. 浏览器渲染兜底、监控轮询等 2.0 限制仍然存在。
5. 前端未做移动端适配;模型管理表单没有"编辑"入口(删除后重建)。

## 四、复现命令

```bash
npm install
npm test
npm start     # http://127.0.0.1:8787 → 智能采集
# 可选:node scripts/mock-ai.mjs 然后用 127.0.0.1:9100/v1 添加 Provider 验证 AI 路径
```

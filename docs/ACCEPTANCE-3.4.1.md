# ImageHunter 3.4.1 搜索覆盖与多语言证据交付验收

> 结论先行:3.4.1 已修复真实历史任务 `task_f9b776a6-eaa` 暴露的"AI 接受 8、任务接受 0"根因,并把搜索覆盖、Provider 可用性、AI/本地/最终三层决策和图片级证据做成可观测、可回归的链路。
> 自动化测试 **121 / 121 通过**。真实重跑 `task_19707b81-10b` 在最终代码下产生 **6 个正式种子、153 条候选图片记录、10 张通过、143 张待复核、1 张去重后实际下载**;这 1 张经逐张看图确认是伊蕾娜。
> 这次真实运行是"精度优先"的结果:143 张待复核不是丢失,而是文本证据不足以证明图片局部就是目标;没有用页面级相关强行下载。
> 另有一次同代码真实运行 `task_859b4a6b-3f9` 只找到 wiki/商品资料页,本地准入 0,系统如实结束为无来源,没有用规则搜索凑种子。这验证了"AI 正常完成但结果不足"不会静默回退。
> 本文的"看图确认"由编码 Agent 完成,不等同于独立人类标注;没有做视觉 AI,也没有用视觉模型改准入。

- 版本:3.4.1(数据库 schema v8)
- 测试:`npm test` → **121 / 121 通过**
- 权威真实任务:`task_19707b81-10b`(本机数据库,可在 `#/tasks/task_19707b81-10b` 查看)
- 真实运行数据:`docs/e2e-3.4.1-elaina.json`;历史尝试:`docs/e2e-3.4.1-elaina-run1.json` ~ `run6.json`
- 历史诊断:`docs/DIAGNOSIS-3.4.1.md`
- 界面截图:`screenshots/task-coverage-3.4.1.png`

---

## 1. 历史任务 f9 的结论

`task_f9b776a6-eaa` 的 AI 摘要说"接受 8 个高相关来源",结构化 finish Action 也确实有 8 个 accepted。但最终任务:

| 层 | accepted | pending | rejected |
|---|---:|---:|---:|
| AI finish | 8 | 4 | 10 |
| AI 未提及 | 0 | 59 | 0 |
| 本地准入 | 0 | 71 | 10 |
| 最终种子 | 0 | — | — |

根因不是"AI 找错",而是:

1. `伊蕾娜（魔女之旅）` 被当成不可拆分的唯一原文;中文标题里的 `伊蕾娜` 不命中,大量页面直接 none。
2. 旧证据模型把所有拉丁转写都压成 weak;即使标题是 `Elaina + Wandering Witch`,也不能升级。
3. 4 次网页检查全部超时/503;失败后没有"搜索标题 + 作品词 + URL 标签 + 可验证 AI evidence"的组合路径。
4. 没有覆盖计划/状态,16 次搜索里 8 次零结果,任务结束前无法判断哪些方向没被真正搜索。
5. 没有保存 AI/本地/最终三层决策,8→0 只能人工反推。

离线回放(不是重新搜索)显示:同一批 81 个候选在新证据模型下 37 个 strong、7 个 weak、37 个 none;AI accepted 的 8 个里 6 个 strong、2 个 weak;按新准入估计 seeds 为 6,而不是 0。

详见 `docs/DIAGNOSIS-3.4.1.md`。

## 2. 3.4.1 的主要改动

### 2.1 多语言主体证据(`discovery/entity-evidence.mjs`)

- 主体拆成 primary + qualifier(作品/领域),完整括号短语仍保留。
- 名称证据与作品/领域证据分层;页面区域分标题/H1/正文/URL/标签/图片 alt。
- 规则:
  - 中/日文原名在标题命中 → strong;
  - 拉丁名单独出现 → weak;
  - 拉丁名 + 作品/领域一致 → strong;
  - 已检查页面与搜索摘要矛盾 → weak + contradiction;
  - 排除词、分类学同名物种、cosplay → conflict。
- 作品词只从 qualifier、intent、关键词和 AI 提供的可验证短语中取;过滤站点名、通用词、以主体名开头的伪作品短语(如 `elaina drawings`、`best fan`)。
- HTML 实体、所有格、URL 标签页(pixiv/danbooru)参与归一;AI evidence 短语只有真实出现在页面文本才生效。
- `mainText` 优先,降低导航/页脚偶发名称的影响。

### 2.2 动态搜索工具目录(`search/tool-catalog.mjs`、`search/web-search.mjs`)

- 每个工具带 mode/group/category/needsProxy/needsKey/configured/available/reason/limitations。
- 未配置 Key、未启用代理、未填 SearXNG 地址的适配器明确 `available=false`,不会交给 AI,也不能算"已覆盖"。
- 新增:
  - `bing-cn-web`(cn.bing.com,真实接入并实测返回中文/英文结果);
  - `searx-web`(用户自建 SearXNG JSON API,未配置时不可用)。
- 真实任务里可用 Provider 9 个;SearXNG/Unsplash/Pexels/Flickr/Pixabay 因未配置被标为 no-tools。

### 2.3 搜索覆盖计划/状态(`ai/coverage.mjs`、`ai/search-agent.mjs`)

- 状态:`unevaluated / not-applicable / available-unsearched / searching / searched / partial / failed / no-tools / budget-exhausted`。
- 真实 search 调用驱动状态:
  - 零结果 = searched,但 accepted=0;
  - 一个引擎成功、一个失败 = partial;
  - 预算跳过不算 Provider 失败;
  - 未执行且有工具 = available-unsearched(gap)。
- FINISH 前检查 gap;有预算时要求 AI 继续搜索,或在 finish.coverage 中逐项说明 notApplicable/noTools/budgetLimited。
- AI 覆盖计划的类别标签归一化,避免"官方资料/作品资料"和"通用网页搜索"重复建方向;旧报告在展示时也会合并重复方向。
- 覆盖率只按"适用且有工具"的方向计算;no-tools 不进入分母。

### 2.4 搜索策略与多轮

- 系统提示升级到 3.4.1:要求 coveragePlan、每轮目的、多语言/站点限定、失败原因分析、finish 的 coverage 说明。
- 完成预算从 1200 提升到 4096,并要求 finish 理由简短、优先保证 JSON 闭合;解决第一次实跑 finish 被截断导致 forced 收尾的问题。
- 预算/轮次耗尽时仍按本地证据收尾,但在 funnel 中标记 forced,不再伪装成 AI 决策。

### 2.5 AI/本地/最终三层决策与漏斗

- 每个候选保存 `aiDecision / aiReason / aiEvidence / localDecision / finalStatus / decisionTrace`。
- 本地复核:
  - AI accepted + conflict → reject;
  - AI accepted + 证据不足 → pending(降级);
  - AI accepted + 非图片源页面(商品/新闻/视频/书籍/资料库)→ pending;
  - AI pending + strong+verified+图片源 → accept(提升);
  - AI rejected 保持 reject,但若本地 strong 则保留 conflict 信息。
- 漏斗:rawResults、去重候选、AI accepted/pending/rejected/unmentioned、本地 accepted/pending/rejected、downgraded/promoted、finalSeeds。
- 若 AI accepted>0 但 localAccepted=0,自动写入 limitation,明确"这批候选不能当成已采到图片"。

### 2.6 页面级 vs 图片级

- 主体 strong 只证明"页面在讲这个角色",不证明"页面是图片源";`discovery/page-kind.mjs` 排除商品/手办/新闻/视频/书籍/wiki/动漫数据库页,强制收尾只接受明确图片源。
- 图片级强证据只保留 alt/图注/imgTitle;nearbyText/anchorText 会混入页面标题/导航,不再单独让图片通过。
- 同一页面多图共用 alt/imgTitle → 标 `altShared/imgTitleShared`,不作为单图证据。
- 图片必须有主体证据;仅关键词/页面主题命中不能通过。
- 任一边 <200px,或面积不到同页最大图 45% → 待复核(图标/卡片/缩略图)。
- 这样牺牲了自动下载数量,但避免把"页面相关"直接当成"图片相关"。

### 2.7 UI

任务详情新增"搜索覆盖"报告:

- 搜索方向/适用/状态/可用与执行 Provider/查询数/原始结果/新候选/接受数/原因;
- Provider 实际效果(queries/ok/failed/raw/new/errors);
- 准入漏斗(AI/本地/修正/最终种子);
- 候选决策链(AI → 本地 → 最终)与可展开证据。

截图:`screenshots/task-coverage-3.4.1.png`。

### 2.8 下载生命周期修复

真实运行暴露:下载队列暂时空闲时 `finalizeDownloads` 会把任务置为 COMPLETED,但爬虫仍在发现新图片,随后阶段又被事件改回 extract,出现 `COMPLETED + extract + running URLs`。

修复:

- `finalizeDownloads` 在爬虫 runner 仍存在时只安排延迟重试,绝不提前完成;
- 爬虫 `.finally` 删除 runner 后,如果仍在 download 阶段且队列为空,补一次收尾;
- 最终任务状态、阶段、下载汇总一致。

### 2.9 三层图库保留

- passed / review(`review_flag='low-confidence'`)/ filtered 仍然互斥统计。
- 本次没有把待复核图强行放进通过层;143 张 review 在 UI 中可见,可人工反馈。
- 图片下载、pHash/SHA 去重、质量过滤、robots/SSRF/安全边界保持。

## 3. 真实运行结果

### 3.1 权威任务 `task_19707b81-10b`

- 描述:`伊蕾娜 魔女之旅 动漫 插画 同人图 官图 绘画作品`
- 状态:`COMPLETED / done`(下载收尾一致)
- AI:`deepseek-chat`,prompt `search-agent/3.4.1`,4 轮,16 次搜索,6 次检查
- 搜索方向:6 个计划;4 个适用;4 个中有 3 个有工具;3/3 有工具方向被覆盖(1 searched + 2 partial);SearXNG/图库 Key 2 个 no-tools;开放馆藏/授权图库 2 个 notApplicable。
  原始运行 JSON 里旧 AI 计划有一个重复类别(显示为 7);UI/诊断按 canonical id 合并后为 6。
- 漏斗:

| 指标 | 值 |
|---|---:|
| 原始结果 | 70 |
| 去重候选 | 51 |
| AI accepted / pending / rejected / unmentioned | 8 / 3 / 14 / 26 |
| 本地 accepted / pending / rejected | 6 / 30 / 15 |
| 本地降级 | 2 |
| AI pending 被提升 | 0 |
| 正式种子 | 6 |
| 图片记录 | 153 |
| passed / review / filtered | 10 / 143 / 0 |
| 去重后实际下载 | 1(6 个变体重复、3 个失败) |

- 1 张下载图经逐张看图确认是伊蕾娜(白/银发、紫瞳、魔女帽、胸针、魔杖);不是靠页面标题推断。
- 143 张 review 主要是壁纸站/合集页中缺图片局部主体证据的图;没有自动下载。

### 3.2 同代码的另一次真实运行 `task_859b4a6b-3f9`

- AI accepted 6 个候选:MyAnimeList、Wikipedia、Baidu Wiki、Heroes Wiki、Wandering Witch Wiki 角色页、手办商品页。
- 本地准入 0:这些是资料/数据库/商品页,不是图片源;系统如实结束为无来源,没有把 wiki 页当种子,也没有回退规则搜索凑数。
- 漏斗:AI 6/7/23/unmentioned35;本地 0/48/23;seeds 0。
- 这验证了"正常 finish 但结果不足时显式结束并保留解释",而不是静默成功或静默回退。

### 3.3 历史尝试(用于证明修复过程,不作为最终成绩)

| 任务 | 结果 | 发现的问题 |
|---|---|---|
| `task_2a3f2e0e-384` | forced 19 seeds / 12 downloads | finish 被 1200 token 截断;手办/商品页被本地强主体证据接受 |
| `task_30bd1514-dfa` | 3 seeds / 6 downloads | 下载图多为壁纸合集里的其他角色,图片级证据不足 |
| `task_15b8bc85-9ed` | 2 seeds / 2 downloads | 1 张正确、1 张错误;主体 0、仅关键词 alt 也能通过 |
| `task_1f98db61-798` | 3 downloads | 1 张官方图正确、图标和壁纸合集图错误;下载提前收尾 |
| `task_19707b81-10b` | 6 seeds / 1 download | 1/1 正确;下载收尾一致 |

这些失败没有被隐藏:它们直接推动了页面类型门、图片主体门、共享 alt 门、尺寸/主图门和下载收尾修复。

## 4. 覆盖报告与 UI

截图:`screenshots/task-coverage-3.4.1.png`

可见内容:

- 搜索方向 6:适用 4、有工具 3、覆盖率 100%;
- 通用网页/插画社区 partial,通用图片 searched;
- Provider 实际查询/成功/失败/原始结果/新候选/错误;
- 漏斗 8/3/14/unmentioned26 → 本地 6/30/15 → 6 seeds;
- 候选决策链可展开查看 AI 理由、本地证据、是否 verified、最终状态。

## 5. 测试

`npm test` → **121 / 121 通过**,0 fail / 0 cancelled / 0 skipped。

新增/覆盖:

- `tests/entity-3.4.1.test.mjs`:主体拆分、多语言组合、拉丁降级、页面检查矛盾、导航/页脚、AI evidence、排除/cosplay/物种、页面类型。
- `tests/coverage-3.4.1.test.mjs`:工具可用性、零结果、partial、预算未搜完、无工具、类别归一化、重复方向合并、覆盖率、候选计数去重。
- `tests/coverage-guard-3.4.1.test.mjs`:过早 FINISH 触发覆盖缺口、预算耗尽。
- `tests/funnel-3.4.1.test.mjs`:AI/本地/最终三层、降级/提升、reject 冲突、seeds。
- `tests/image-level-3.4.1.test.mjs`:页面相关≠图片相关、shared alt、尺寸/主图、响应式变体。
- `tests/web-3.4.1.test.mjs`:bing-cn-web/searx-web、SearXNG JSON。
- 既有 3.4/3.2/爬虫/下载/安全测试全部保留。

## 6. 诚实限制

1. 没有独立人类标注;看图确认由编码 Agent 完成,且只看了实际下载的图片,没有逐张看 143 张 review。
2. 网页检查失败率仍高(Pixiv/Danbooru/部分 wall 站超时/403/404);没有绕过验证码/登录/付费墙。
3. 日文片假名姓名(如 `イレイナ`)没有完整转写到中文主体;相关页面可能停在 weak/pending。
4. 文本证据无法证明"图片里一定是这个角色";最终策略是宁可 review,不自动下载。因此 40 张目标只自动得到 1 张,recall 仍低。
5. AI 输出仍是概率性的;同代码另一次运行只找到资料页、0 种子。覆盖报告会如实显示,不会用规则搜索补数。
6. 真实运行受搜索预算/轮次影响;test driver 曾提前终止一次运行,该任务不计入验收。
7. 动态目录只反映当前配置的 Key/代理/SearXNG;未配置的工具显示 no-tools,不是已覆盖。

## 7. 变更文件

- `discovery/entity-evidence.mjs`、`discovery/page-kind.mjs`
- `search/tool-catalog.mjs`、`search/web-search.mjs`
- `ai/coverage.mjs`、`ai/search-agent.mjs`、`ai/prompts/search-agent.system.md`
- `services/nl-task-service.mjs`、`services/task-service.mjs`
- `storage/db.mjs`(schema v8)、`storage/discoveries.mjs`
- `core/relevance.mjs`、`core/image-extractor.mjs`、`core/parser.mjs`
- `public/ui.js`、`public/index.html`、`package.json`
- `docs/DIAGNOSIS-3.4.1.md`、`docs/API.md`、本文件
- `tests/*-3.4.1.test.mjs` 及既有测试调整
- `scripts/e2e-real-3.4.1.mjs`、`scripts/screenshot.mjs`
- `screenshots/task-coverage-3.4.1.png`、`docs/e2e-3.4.1-elaina*.json`

## 8. 复现

```bash
npm test
node scripts/e2e-real-3.4.1.mjs
node scripts/screenshot.mjs "http://127.0.0.1:8798/#/tasks/task_19707b81-10b" screenshots/task-coverage-3.4.1.png 7000 1400 "#diag-box"
```

真实运行需要本机已配置 AI Provider、代理/搜索设置;未配置的 Provider 会在覆盖报告中显示为不可用。

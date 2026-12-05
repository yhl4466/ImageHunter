# ImageHunter 3.4.1 真实任务诊断:AI 接受 8,任务接受 0

## 1. 诊断对象

- 任务 ID:`task_f9b776a6-eaa`
- 任务名:`智能采集:伊蕾娜（魔女之旅）`
- 原始描述:`伊蕾娜 魔女之旅 动漫 插画 同人图 官图 绘画作品`
- 状态:`COMPLETED`,阶段 `review / skipped`
- 结束信息:`有 71 个候选证据不足,已进入待人工复核;没有来源通过准入审查,未启动爬虫`
- 数据来源:`data/imagehunter.db` 的 `tasks`、`ai_runs`、`ai_steps`、`task_activities`、`discoveries`
- 说明:本节只使用真实数据库中的结构化 Action、工具结果、候选准入和任务统计,不把 AI 摘要当成事实。

## 2. 用户看到的与结构化记录

AI 摘要写的是"已接受 8 个高相关来源,另有 4 个聚合/资料页待验证"。但结构化 finish Action 与最终任务状态是:

| 层 | accepted | pending | rejected | 说明 |
|---|---:|---:|---:|---|
| AI finish Action | 8 | 4 | 10 | AI 真实选择的候选 |
| AI 未提及 | 0 | 59 | 0 | 59 个候选未进入 finish 的任何列表 |
| 本地准入 | 0 | 71 | 10 | 8 个 AI accepted 被本地降级 |
| 最终种子 | 0 | — | — | 没有来源进入爬虫 |

候选总数 81。也就是说:`8 个 AI accepted` 不是 8 个任务接受,而是 8 个被本地证据模型全部降级为 pending。UI/摘要只展示了 AI 摘要,没有把这条"AI → 本地 → 最终"的漏斗展示出来。

## 3. 真实执行过程

- 模型:`deepseek-chat`,prompt `search-agent/3.4`,2 轮,16 次搜索,4 次网页检查,8,578 prompt + 1,369 completion tokens。
- 搜索原始结果约 110 条,去重后 81 个候选。
- 4 次网页检查全部失败:
  - Fandom 图片画廊:超时;
  - Zerochan:HTTP 503;
  - ArtStation 作品页 ×2:超时。
- 搜索引擎真实效果:
  - `bing` 2 次返回 20 条;`artstation` 1 次 10 条;`ddg-web` 4 次 40 条;`bing-web` 4 次 40 条;
  - `pixiv` 4 次、`danbooru` 3 次、`duckduckgo` 1 次均返回 0 条。
- 16 次搜索中有 8 次零结果,但 3.4 没有覆盖计划/状态,无法在任务结束前判断"哪些方向没被真正搜索"。

## 4. 8 个 AI accepted 的本地复核结果

| 候选 | 旧证据 | 新模型(3.4.1) |
|---|---|---|
| Elaina/Image Gallery / Wandering Witch Wiki | weak(仅拉丁) | strong(Elaina + Wandering Witch) |
| Elaina, Official Art - Zerochan | weak(拉丁+领域) | weak(只有 Elaina,缺作品证据) |
| ArtStation - Elaina / Wandering Witch | weak(仅拉丁) | strong |
| Wandering Witch: The Journey of Elaina - ArtStation | weak(仅拉丁) | strong |
| Wandering Witch: The Journey of Elaina - pixiv | weak(拉丁+领域) | strong |
| # Elaina Drawings - pixiv | weak(仅拉丁) | strong(标题/摘要出现 Wandering Witch) |
| Official Art of Elaina by Majo No Tabitabi's Mangaka - Tumblr | weak(仅拉丁) | strong(实体/所有格归一后命中 Majo No Tabitabi) |
| Wandering Witch: The Journey of Elaina Artwork - DeviantArt | weak(仅拉丁) | strong |

Zerochan 在新模型下仍然是 weak,这是有意保留的安全边界:页面只有"Elaina + 动漫图库"这个拉丁名与站点类型,没有作品/领域证据;站点知名度不能代替主体证据。它应该继续 pending 或通过网页检查补充证据,而不是无条件接受。

## 5. 根因

### 5.1 括号主体被当成不可拆分的唯一原文

3.4 的 `buildSubjectProfile` 把 `伊蕾娜（魔女之旅）` 整体作为 raw 短语,没有把 `伊蕾娜` 拆成 primary、把 `魔女之旅` 拆成作品上下文。结果:

- 中文标题 `伊蕾娜 魔女之旅 插画` 不含完整括号短语 → 旧模型 `none`;
- 22 个未被 AI 提及、但新模型可判 strong 的候选,主要就是这类中文页面。

### 5.2 拉丁转写被机械降级

旧模型即使看到 `Elaina + Wandering Witch` 也只会返回 weak,因为拉丁名单独出现和"拉丁名 + 作品上下文"没有分层,最终都落到 `weak`。这次 8 个 AI accepted 里,6 个其实已经具备组合证据,却全部被降级。

### 5.3 网页检查失败后没有可用的本地组合证据

4 个被自动检查的候选全部失败。旧模型没有"搜索标题 + URL 标签 + 作品词 + AI 提供的、可在页面文本中验证的短语"的组合路径,失败后只能 weak。AI 给出的 evidence 短语也没有被本地校验和利用。

### 5.4 覆盖不可见

16 次搜索、8 次零结果,但没有覆盖计划、方向状态、Provider 效果和缺口。AI 说"来源已覆盖",系统无法用真实调用反驳,也无法要求它补搜。

### 5.5 漏斗不可追溯

最终只存了 `status=pending/reject`,没有保存 `aiDecision`、`localDecision`、`finalStatus` 和决策链。于是"8 个 AI accepted 为什么变成 0"只能靠人工反推。

## 6. 3.4.1 的对应修复

1. `discovery/entity-evidence.mjs`
   - 拆分 primary + qualifier;
   - 名称/作品/页面区域分层;
   - 拉丁名单独出现仍 weak;拉丁名 + 作品/领域 → strong;
   - 中/日文原名标题命中 → strong;
   - URL 标签页、HTML 实体、所有格、AI evidence 短语(必须真实出现在页面)参与组合;
   - 过滤站点名、通用词、以主体名开头的伪作品短语;
   - `mainText` 优先,降低导航/页脚偶发名称的影响。
2. `search/tool-catalog.mjs` + `search/web-search.mjs`
   - 动态发现真实可用工具,Key/代理/SearXNG 缺失明确不可用;
   - 新增 Bing 中国站网页 Provider 和 SearXNG 网页 Provider;
   - 只把可用工具交给 AI,避免"源码里有适配器 = 已覆盖"。
3. `ai/coverage.mjs` + `ai/search-agent.mjs`
   - 覆盖计划/方向/Provider/缺口状态;
   - 真实 search 调用驱动状态,零结果只算 searched 不算有效来源;
   - FINISH 前检查缺口,必要时要求 AI 继续搜索或在 coverage 中说明不适用/无工具/预算不足。
4. `ai/search-agent.mjs` + `services/nl-task-service.mjs` + `storage/discoveries.mjs`
   - 保存 AI/本地/最终三层决策链和漏斗;
   - 本地降级、AI pending 被验证后提升、AI reject 与本地强证据冲突都保留。
5. `public/ui.js`
   - 任务详情新增"搜索覆盖"报告:方向状态、Provider 效果、准入漏斗、候选决策链。

## 7. 对 f9 的离线回放(不是重新搜索)

用 3.4.1 证据模型对 f9 已保存的 81 个候选做离线重算:

| 旧最终状态 | 数量 |
|---|---:|
| pending | 71 |
| reject | 10 |
| accept | 0 |

新证据强度:

| strong | weak | none |
|---:|---:|---:|
| 37 | 7 | 37 |

其中 AI accepted 的 8 个:6 个 strong、2 个 weak;AI pending 的 4 个:3 个 strong、1 个 weak。按 3.4.1 的准入策略(accepted+strong → accept;accepted+weak → pending;pending+strong+verified → accept;rejected 保持 reject 但保留本地冲突),离线估算最终 seeds 为 **6** 而不是 0。

这只是对历史候选的离线回放,不能替代重新搜索,也不能证明这 6 个页面现在仍可访问或一定包含合格图片。真实重新搜索的结果见 `docs/ACCEPTANCE-3.4.1.md`。

## 8. 结论

f9 不是"AI 找错了 8 个来源",而是:

> AI 接受的是英文/日文作品页,本地证据模型只认完整中文括号短语和拉丁名机械降级,4 个页面检查又全部失败;同时没有覆盖报告和决策链,导致任务层接受 0 且无法解释。

修复重点因此不是放松准入,而是把"名称 + 作品/领域 + 页面区域 + 可验证证据"组合起来,并把 AI/本地/最终三层结果如实展示。

## 9. 第一次 3.4.1 实跑暴露的新问题

第一次用同一描述真实重跑生成 `task_2a3f2e0e-384`,结果:

- AI 在第 4 轮确实输出了 finish,但 `maxTokens=1200` 把 JSON 截断,解析失败;
- 4 轮用满、16 次搜索用满,系统只能按本地证据 forced 收尾;
- 本地接受了 19 个强主体页面,其中包含手办/商品/新闻/轻小说商品页;
- 46 个资产中 44 个 passed,但很多只有页面标题/附近文字命中,不是图片自身 alt/图注/标题命中。

这说明"主体 strong"仍不等于"页面是图片源",也不等于"这张图是目标图"。随后做了三项收紧:

1. `pageContentKind` 页面类型分类:商品/手办/新闻/视频/书籍/角色 wiki 资料页不再仅凭主体 strong 进入爬虫;强制收尾只接受明确图片源。
2. 图片级强证据只保留 alt/图注/imgTitle;nearbyText/anchorText 会混入页面标题/导航,不再单独让图片通过。
3. finish completion 预算从 1200 提升到 4096,并要求 finish 理由简短、优先保证 JSON 闭合。
4. 覆盖计划的类别标签归一化,避免"官方资料/作品资料"和"通用网页搜索"重复建方向;预算跳过的查询不再计为 Provider 失败。

第二次真实重跑(`task_30bd1514-dfa`)用于验证以上修正,结果见 `docs/ACCEPTANCE-3.4.1.md`。

## 10. 第二次/第三次实跑继续暴露的问题

第二次实跑(`task_30bd1514-dfa`)AI 正常 finish,最终 3 个种子、6 张下载;但人工看图发现多数是壁纸站/合集页里的**其他角色**。第三次(`task_15b8bc85-9ed`)收紧页面类型后仍有 1/2 错误。第四次(`task_1f98db61-798`)下载 3 张:1 张官方 5 周年视觉正确,1 张 120×120 图标错误,1 张壁纸站其他角色错误。

具体根因:

1. **图片没有主体证据也能通过**:下载资产的评分里 `subject=0`,只有 `alt=伊蕾娜/二次元` 这种关键词命中,页面主题又给了 0.37,于是 pass。主体组用的是完整括号短语,和 alt 的短名不一致。
2. **同页多图共用 alt**:合集/社区页给所有图片套同一个 alt,评分器把它当成了"这张图"的局部证据。
3. **缩略图/卡片图**:120×120 图标、同页较小卡片图没有尺寸/主图约束。
4. **下载提前收尾**:下载队列暂时空闲时 `finalizeDownloads` 把任务置为 COMPLETED,但爬虫仍在发现新图片,随后阶段又被事件改回 extract,出现 `COMPLETED + extract + running URLs` 的不一致状态。

对应修复:

- 图片级必须有主体证据;仅关键词/页面主题命中不能通过。
- 同页重复 alt/imgTitle 标记 `altShared`/`imgTitleShared`,不再作为局部证据。
- 图片任一边 <200px、或面积不到同页最大图 45% → 待复核(图标/卡片)。
- `finalizeDownloads` 在爬虫 runner 仍存在时只安排延迟重试,绝不提前完成;爬虫结束后的 `.finally` 再补收尾。

最终代码的权威实跑为 `task_19707b81-10b`:6 个正式种子、153 条图片记录、10 张通过、1 张去重后下载,下载图逐张看图确认是伊蕾娜。同一代码的 `task_859b4a6b-3f9` 只找到 wiki/商品资料页,本地准入 0,系统如实结束为无来源,没有规则搜索凑数。完整结果见 `docs/ACCEPTANCE-3.4.1.md`。



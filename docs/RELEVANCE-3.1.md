# ImageHunter 3.1 相关性引擎与数据流

## 1. 审查发现的问题(以真实代码为准)

| 问题 | 证据 |
| --- | --- |
| 页面上下文没有进入评分 | `parseHtml` 只返回 title/lang/canonical/images/links;`extractImages` 只带 alt/width;`crawler` 调 `onImage(a)` 时不补任何页面字段。评分器里读的 `asset.pageTitle / pageText` **永远是空的** |
| 字段等价、无权重 | 旧 `scoreAsset` 把 alt/url/正文拼成一个字符串做 substring 计数 |
| 同义词语义错误 | NL 层把主体+同义词摊平成 `matchTerms`,旧评分按"命中的词数 / 总词数"算覆盖率 → 同义词被当成"必须全部命中" |
| 页面闸门只看正文 | 旧闸门用 `htmlToText` 的纯文本算覆盖率,标题/H1/描述不参与;低于阈值直接丢弃页面 |
| 预算语义混淆 | `maxImages` 同时作为"候选上限"和爬虫停止条件,候选达标就停,而不是有效结果达标才停 |
| 浏览器触发面窄 | 只在"正文稀薄"时渲染;静态拿到 0 图但明显是 JS 页时不重试 |
| 无法解释 | 只有一个总分,没有"哪个字段命中了什么" |
| 无低置信概念 | 没有 alt/图注的图片直接按 0 分处理 |

## 2. 新数据流

```
HTML
 └─ parser.parseHtml
      ├─ 页面:title / description / h1 / headings / text(可见文本)
      └─ 图片候选:{url, kind, alt, title, caption, nearbyText, anchorText}
 └─ image-extractor.extractImages
      └─ 资源对象 = 图片自身字段 + pageTitle/pageDescription/pageH1/pageText
 └─ crawler.onImage → task-service
      └─ relevance.scoreAsset(asset, intent)
           ├─ 分组:subject / keywords / styles / exclude
           ├─ 字段加权:alt/caption/imgTitle/nearby/anchor/page*/filename/url
           ├─ 输出:relevance + dimensions + evidence + missing + confidence + reviewFlag
           └─ 决策:排除 → 丢弃;明确低分 → 丢弃;证据不足 → 入库待复核;通过 → 下载
```

## 3. 字段权重

| 字段 | 权重 | 说明 |
| --- | --- | --- |
| alt | 1.00 | 图片自身描述,最强证据 |
| caption(图注) | 1.00 | 与图紧密关联 |
| imgTitle | 0.95 | title 属性 |
| nearbyText | 0.85 | 图片前 240 字上下文 |
| anchorText | 0.80 | 图片所在链接文本 |
| pageTitle | 0.60 | 页面主题 |
| pageH1 | 0.60 | 页面主标题 |
| pageDescription | 0.55 | meta description |
| filename | 0.55 | 文件名(弱证据) |
| imageUrl | 0.45 | URL 路径 |
| pageText | 0.30 | 页面正文(补充) |
| sourceDomain | 0.20 | 站点名(极弱) |

## 4. 分组与打分

- 主体组:`subject` + `subjectTerms`(同义词),组内命中任一即可
- 属性组:`keywords` 中与主体不重复的部分
- 风格组:`styles`
- 排除组:`exclude` + `excludeTerms`,任意字段命中即否决
- 打分:`0.45×主体 + 0.25×属性 + 0.10×风格 + 0.20×页面主题`,每项取"命中词在全字段里的最高权重"
- 精确短语(含空格且整段出现)额外 +0.1 权重
- 没有任何需求词时不做文本判断,relevance 固定 0.5

## 5. 低置信策略

若图片缺少 alt/图注/标题/附近文字/锚文本(只有 URL 或页面正文),且分数低于阈值:
标记 `reviewFlag='low-confidence'`,**入库但不下载**,前端可用"待复核"筛选;不再按 0 分丢弃。
这样既不污染下载队列,也不会因为缺文本而误删可能的有效图。

## 6. 页面策略

- 页面相关度改为 `scorePageRelevance`:标题(1.0)/H1(0.9)/描述(0.8)/正文(0.4)/URL(0.5) 取最高命中权重
- 只有"非种子页 + 正文 > 200 字 + 主题词全不命中"才跳过(threshold 0.12);标题命中即可继续
- 因此"分类页暂时没有图片但主题相关"仍会继续探索(有专门测试)
- 图流站(flickr 等)只抓种子页,不递归,避免图流扩散

## 7. 浏览器渲染

- 触发条件:正文稀薄(`isThinHtml`)**或** `looksDynamic`(script ≥ 6 / 懒加载属性 ≥ 4 / 空 #app 根节点)
- 二次机会:静态解析 0 图且 looksDynamic → 再渲染一次并重新解析
- 上限:每任务 `maxBrowserRenders`(默认 20),失败计入 `browserFailures` 并回退静态结果
- NL 任务默认开启(`useBrowserFallback: true`)

## 8. 预算与停止

- 「`downloadLimit`」= 用户要求的有效图片数;达到后 `crawler.requestStop('target-reached')`,正常收尾
- 停止条件只有:达到目标有效图数 / 队列排空 / maxPages / maxCandidates / 取消。**候选数量不再触发提前结束**
- `maxCandidates`(默认 = 目标×10)是安全阀,防止无关站点撑爆队列;`maxPages/maxDepth/maxBrowserRenders` 同样是上限而非目标
- 域名连续失败默认 3 次才熔断,成功一次即清零,避免误判
- 候选数与有效数分开:assets 表记录通过/待复核,明确不相关的不入库

## 9. 用户反馈

`POST /api/assets/:id/feedback {relevant:boolean}` → 写入 `assets.extra.feedback`,只记录不自动改评分;可作为后续评测集与权重调整依据。

## 10. 数据库迁移(v4)

`ALTER TABLE assets ADD COLUMN confidence REAL / score_breakdown TEXT / review_flag TEXT` + 索引 `idx_assets_review`;
只增列,旧数据默认 NULL,不影响 3.0 任务与资源。

## 11. 未实现(明确标注)

- **登录会话管理(需求 9.2)未实现**:没有会话存储、Cookie 加密、撤销入口,也没有遇到验证码自动暂停的检测逻辑。
- 原图识别率、动态页成功率未做规模化统计。
- 人工标注集只有合成样本,尚未用真实站点标注。

## 12. 文件清单

新增:`tests/relevance-3.1.test.mjs`、`docs/RELEVANCE-3.1.md`、`docs/ACCEPTANCE-3.1.md`
修改:`core/parser.mjs`(上下文提取)、`core/image-extractor.mjs`(字段传递)、`core/relevance.mjs`(引擎重写)、`core/crawler.mjs`(页面闸门/浏览器/预算)、`services/task-service.mjs`(低置信与目标停止)、`storage/db.mjs`(v4)、`storage/assets.mjs`(新列/反馈)、`services/api-routes.mjs`(反馈接口)、`public/ui.js`(待复核筛选/反馈按钮)

# ImageHunter 3.2.1 专项修复:主体证据与实体消歧

## 1. 根因

3.2 仍存在四个会导致"搜到无关网页"的漏洞:

1. **拉丁转写被当成充分证据**:`reviewCandidate» 里中文主体 + `elaina» 命中即可接受,而 `elaina» 也是蛾类学名、普通人名。
2. **图库路径误准入**:`GALLERY_HINT» 参与接受判断(`styleHit || GALLERY_HINT»),导致 `/photos/»、`/artwork/» 本身成了证据。
3. **AI 可以提升状态**:`applyRerank» 允许 pending → accept,且 `matchedSubject» 由模型自报,没有任何本地复核。
4. **查询在人工修改前生成**:`create()» 用 `parsed.queries»(基于 AI 条件)去搜索,人工改过的主体/关键词没有进入实际查询;同时查询只用了主体和风格,没有利用「魔女之旅/同人图」等结构化关键词。

## 2. 主体证据分级(统一实现)

新模块 `discovery/entity-evidence.mjs»,所有入口共用:

| 证据 | 强度 | 结果 |
| --- | --- | --- |
| 用户主体原文出现在标题/正文/URL | strong | accept |
| 确认别名(非拉丁转写) | strong | accept |
| 仅拉丁转写(如 elaina) | weak | **pending**,即使 URL 含 gallery/photos |
| 拉丁转写 + 分类学语境(moth/species/学名) | conflict | reject |
| 拉丁转写 + cosplay/其他实体 | conflict | reject |
| 命中排除词 | conflict | reject |
| 无主体证据(哪怕域名是 artstation/wikimedia) | none | reject |

图库路径只剩同分时 +0.02 的排序权重,不再参与状态判定。

## 3. reviewCandidate 修改

- 删除所有基于 `GALLERY_HINT» 的接受分支。
- 改为调用 `assessEntityEvidence»,按 strong/weak/none/conflict 映射 accept/pending/reject。
- 证据对象随候选返回(`entity.strength/matched/reasons»),写入种子 provenance 与诊断。

## 4. AI 二次排序准入规则

状态机(`applyRerank»):

| 规则结果 | AI accept | AI pending | AI reject |
| --- | --- | --- | --- |
| accept | accept | pending | reject |
| pending | **保持 pending** | pending | reject |
| reject | **保持 reject** | reject | reject |

- AI 的 `matchedSubject» 不再作为证据;主体证据只由本地 `assessEntityEvidence» 判定。
- 每次重排前对候选原文重新跑一遍本地排除词/同名实体检查,AI 漏掉也拒绝。
- 结构校验:未知 URL 丢弃、decision 白名单、relevance 归一;非法 JSON/模型失败保留规则结果。

## 5. 查询生成

`expandQueries» 现在按最终条件生成(最多 6 条,全部含主体):

1. 主体
2. 主体 + 关联作品/领域(最长的结构化关键词,如 魔女之旅)
3. 主体 + 风格(illustration)
4. 主体 + 图片类型
5. 主体 + 第二个关键属性
6. 原始描述(legacy,旧版对照)

每条带 `kind/subject/includesSubject/reasons/createdAt»;无主体查询直接不生成。

## 6. 人工修改 → 查询重建顺序

`create()» 现在是:解析 → 应用人工修改 → 重算 matchTerms → **重新 expandQueries** → 来源发现 → 保存。`config.queries» 与返回的 `queries» 都是最终执行版本,与诊断页一致。

## 7. 搜索结果证据保留

候选合并按页面去重,保留:

- 所有来源证据 `sources:[{engine,query,rank,title}]»
- 首个可用标题/摘要/标签
- 图片直链(`imageUrl»,不当作已访问页面)
- 命中次数

去重不会因为多个来源指向同一页面而丢掉其他来源。

## 8. 旧版搜索

- `/api/search»、旧版搜索页、各引擎适配器均保留,未改动。
- 新版用 `legacy» 查询(原始描述)调用同一批真实引擎,属于真实搜索能力。
- 仓库内的新旧对照实验使用同一 fake searchFn,属**逻辑对照**,不是真实网络准确率;真实网络 P@K 未执行。

## 9. 图片库展示

- 默认筛选改为「只看通过筛选」;通过 = `filtered_reason IS NULL 且 review_flag 为空»。
- 待复核、被过滤需手动切换;每张图显示来源页链接、缺失条件、评分与置信度。

## 10. 文件清单

新增:`discovery/entity-evidence.mjs»、`tests/entity-3.2.test.mjs»、`docs/FIX-3.2.1.md»
修改:`discovery/source-finder.mjs»、`ai/rerank.mjs»、`ai/expand.mjs»、`services/nl-task-service.mjs»、`storage/assets.mjs»、`public/ui.js»、`tests/rerank-3.2.test.mjs»、`tests/search-3.2.test.mjs»、`package.json»、`public/index.html»

数据库无变更(沿用 v5)。

## 11. 验证状态

| 项目 | 状态 |
| --- | --- |
| 单元/集成(mock) | 通过,72 项全绿 |
| 真实搜索 API | 未执行(本环境无稳定外网/代理,不虚报) |
| 真实图片精确率 | 未执行(缺人工标注集) |
| 端到端(fixture 站) | 通过(3.1/3.2 既有用例 + 条件流) |
| AI 重排真实模型 | 未验证(仅 mock OpenAI) |

## 12. 已知限制

- 证据分级是规则式:对"同名但同领域"的页面仍需人工/AI 复核。
- 词典别名依赖 AI/规则给出的 subjectTerms;没有别名库。
- 旧版真实网络对照与人工标注 P@K 仍是待办。

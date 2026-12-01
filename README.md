# ImageHunter · 多源图片搜索与下载器

一句话说清:输入关键词 → 同时向 **6 个不同性质的图源**发起搜索 → 按授权策略过滤 → 结果**流式**边到边展示 → 单张或批量下载。

## 为什么"网站数量"比"浏览器数量"重要

这里是 6 条**互不相同**的数据通道,不是同一个引擎换皮:

| 来源 | 类型 | 授权信息 | 需要代理 | 说明 |
| --- | --- | --- | --- | --- |
| Bing 图片 | 通用图片搜索 | ✅ 只用其版权筛选(可免费使用) | ❌ | 中英文覆盖面最大 |
| Wikimedia Commons | 知识库 | ✅ 逐张 CC/PD | ❌ | 质量高、许可明确 |
| Openverse | 开放授权聚合 | ✅ CC / 公有领域(逐张) | ✅ | 聚合 Flickr 等 CC 库 |
| DuckDuckGo 图片 | 通用图片搜索 | ❌ | ✅ | 结果量大;部分网络需代理 |
| ArtStation | 创作社区 | ❌ | ✅ | 数字艺术/插画,会拉项目详情取大图 |
| 360 图片 | 通用图片搜索 | ❌ | ❌ | 中文图源多 |

安全模式只向"授权明确"的三家发请求(Bing 版权筛选 / Wikimedia / Openverse),
结果只保留公有领域与 CC;"授权未知"的三家默认不爬。

## 代理(解锁被墙站点)

设置里填 SteadyLink 的 HTTP 端口(默认 `http://127.0.0.1:10901`),Openverse /
DuckDuckGo / ArtStation 就会走代理。程序自带 CONNECT 隧道实现(Node 原生 fetch 不支持代理),
也可以填任何 HTTP 代理,例如 `http://127.0.0.1:7890`。

关掉代理时,需要代理的来源会显示"需要代理"并自动跳过。

## 多关键词与准确度

搜索框用**空格分隔多个关键词**,例如:

```
二次元 魔女之旅 伊蕾娜
```

处理链路:

1. **查询构建**:Bing / DuckDuckGo 会把每个词加引号变成短语(中文尤其明显);
   Openverse / 360 用空格连接。
2. **命中打分**:在每个结果的 标题 / URL / 来源页 / 标签 里找关键词,
   标题命中 +2 分,其它字段 +1 分。
3. **匹配模式**(设置里可切):
   - `全部命中`(默认):每个关键词都要出现,精度最高
   - `至少一个`:放宽召回
   - `不过滤`:完全信任引擎
4. **召回保护**:没有全部命中的结果时,先退到"命中任一";仍然没有就展示引擎原始结果并打上 **低相关** 角标。
5. 单个关键词时引擎自身已排序,程序只在能验证时优先展示可验证的结果。

实测:`魔女之旅 伊蕾娜` → 3 条全部是伊蕾娜(百度贴吧图集、手办、CORE 插画),
不再混入同名的真人/风景图。

## 流式展示(边爬边看)

搜索走 `/api/search/stream`(SSE):

- 每个引擎完成立刻推一批结果,前端 **append** 卡片并淡入
- 顶部进度条按"已完成引擎 / 总引擎"推进
- 引擎行实时变色:绿色=成功并显示数量与耗时,红色=失败原因
- 全部完成后再补最终统计(总数 / 过滤数 / 总耗时)

实测首个结果批次约 0.7s 出现(360),Bing 约 1s,Wikimedia 约 2s,Openverse 经代理约 4s。

## 目录结构

```
image_hunter/
├── server.mjs      HTTP 服务:静态页 + /api/search(/stream) /api/thumb /api/download /api/config
├── engines.mjs     6 个图源适配器(每个就是一个 search(q, limit, ctx))
├── proxy.mjs       HTTP CONNECT 隧道(给 Node 的 fetch 加代理能力)
├── query.mjs       多关键词解析 / 查询构建 / 命中打分 / 匹配策略
├── license.mjs     授权文本与 CC 代码 → 四档(pd / cc / unknown / restricted)
├── settings.json   设置持久化
├── downloads/      下载结果(<关键词>/ + index.json 记录 sha256)
├── public/         index.html / app.js / style.css
└── screenshots/    界面截图
```

## 快速开始

```bash
node image_hunter/server.mjs      # 需要 Node 18+,零依赖
# 浏览器打开 http://127.0.0.1:8787
```

Windows 双击 `start_server.bat`。深链:`/?q=关键词`、`/?settings=1`。

## API

```bash
# 流式(SSE,每行 data: {json})
curl -N "http://127.0.0.1:8787/api/search/stream?q=%E4%BC%8A%E8%95%BE%E5%A8%9C&limit=20"

# 一次性 JSON
curl "http://127.0.0.1:8787/api/search?q=red%20panda&limit=20"

# 下载
curl -X POST http://127.0.0.1:8787/api/download -H "content-type: application/json" \
  -d '{"query":"red panda","items":[{"url":"https://...","page":"https://...","title":"x"}]}'
```

SSE 事件:`start`(引擎清单/关键词/策略) → `engine`(单个来源完成或失败) → `items`(该来源的结果) → `done`(统计)。

## 实现要点

- **缩略图代理**:浏览器直连图床常被 referer 防盗链拦,统一由本地服务代取并缓存;
  直连失败自动改走代理(Openverse/Flickr 图床必须走)。
- **Bing 缩略图**:`ts*.mm.bing.net` 在部分网络被 RST,自动改写成 `th.bing.com` 同图入口。
- **防 SSRF**:下载/代理只允许 http(s),DNS 解析后拒绝内网与保留地址,单图上限 30MB。
- **去重**:搜索按原图 URL;下载按 sha256,重复图不会重复写盘。
- **失败隔离**:每个来源独立 try/catch,一个挂掉不影响其他;错误原因显示在来源条上。

## 已知限制

- DuckDuckGo 在某些出口 IP 会返回 202 反爬挑战,界面会显示红色错误(不影响其他来源)。
- ArtStation 只取项目封面 + 前 10 个项目的详情大图,数量受此限制。
- Bing 的"版权筛选"是 Bing 自己标的,不代表法律意义上的授权,商用前请点"来源页"核对。
- 站点改版可能让某个来源失效,改对应适配器即可(接口签名统一为 `search(q, limit, ctx)`)。

## 授权与免责

图片版权归原作者。程序默认只抓取并展示"声称可公开使用"的图片;开启"允许抓取非公开使用图片"
后抓取/使用的一切后果由操作人自行承担。仅供个人学习研究,请遵守目标站点服务条款与 robots。
## 语义组:一次搜索吃下中英日多种写法

同一含义的多个写法用 `|` 分组,组内**任一命中即可**,组与组之间**要全中**:

```
二次元 魔女之旅|elaina 伊蕾娜|伊蕾娜
```

- 拉丁字母来源(Openverse / Wikimedia / ArtStation / 各家馆藏 / booru)会**自动挑英文那一个词**去查
- 中文来源(Bing / 360)用中文那一个
- 同一个词被多个组选中时会去重,不会出现 `elaina elaina`
- 匹配时按"组"计命中:英文结果命中 `elaina` 就同时满足两个组,不会被中文词误杀

## 来源清单(16 条通道)

| 分组 | 来源 | 授权 | 代理 | 备注 |
| --- | --- | --- | --- | --- |
| 搜索引擎 | Bing 图片 | ✅ 版权筛选 | ❌ | 主力 |
| 搜索引擎 | DuckDuckGo | ❌ | ✅ | 出口 IP 被 202 挑战,常失败 |
| 搜索引擎 | 360 图片 | ❌ | ❌ | 中文图源 |
| 知识库 | Wikimedia Commons | ✅ | ❌ | CC/PD |
| 开放授权 | Openverse | ✅ | ✅ | CC/PD 聚合 |
| 创作社区 | ArtStation | ❌ | ✅ | 拉详情取大图 |
| 壁纸 | Wallhaven | ❌ | ✅ | SFW 壁纸 |
| 公共领域馆藏 | 芝加哥艺术博物馆 | ✅ PD | ✅ | IIIF 高清 |
| 公共领域馆藏 | 克利夫兰艺术博物馆 | ✅ CC0 | ✅ | 开放获取 |
| 公共领域馆藏 | NASA 图像库 | ✅ PD | ✅ | 航天/地球 |
| 公共领域馆藏 | 美国国会图书馆 | ✅ PD | ✅ | 历史照片 |
| 免费图库 | Unsplash / Pexels / Pixabay | ✅ 免费商用 | ✅ | **需自行申请 Key** |
| 站点定向 | Pixiv / Danbooru | ✅ Bing 版权筛选 | ❌ | 用 Bing `site:` 索引,目前已失效(见下) |

## 扩大广度:我实测过的结论

**能加、已加(无需 Key)**

- 博物馆/档案馆的开放接口:artic.edu、clevelandart、NASA images、loc.gov —— 都是公有领域,而且返回字段规整,是最划算的广度来源
- Wallhaven:壁纸站,有 SFW 过滤,API 免费

**能加、需要 Key(已留好输入框)**

- Unsplash、Pexels、Pixabay:免费额度够个人用,申请 1 分钟

**想加但被挡住的(实测结论)**

| 目标 | 结果 | 原因 |
| --- | --- | --- |
| Danbooru / Safebooru / Konachan | 403 | Cloudflare JS 挑战,非浏览器内核过不去 |
| Gelbooru | 429 | 限流 |
| Reddit | 403 | 无 OAuth 拒绝 |
| Google / Baidu / Sogou | 超时 / Forbid spider | 反爬 |
| DuckDuckGo | 202 challenge | 同上,JS 挑战 |
| Pinterest / Instagram / Pixiv / DeviantArt | 需登录 | 无公开检索接口 |

**还没试但值得做的**

- 自建 **SearXNG** 实例(JSON 输出),一个接口聚合几十个引擎,是"广度"的最优解
- Flickr API、Europeana、Smithsonian、Rijksmuseum(都要 Key,但都是 CC/PD 富矿)
- Internet Archive advancedsearch + `services/img`,可挖老照片
- TMDB(海报)、Cover Art Archive(唱片封面),垂直但量大

结论:**广度靠"接口型来源"而不是"爬网页"**。凡是提供公开 JSON 的(博物馆、开放图库、聚合器)都能稳定接;
凡是靠 JS 渲染 + Cloudflare 的(boory 站、社交平台),要么用官方 API/Key,要么必须上真浏览器内核。
## SearXNG 接入(自建实例)

SearXNG 是一个能把几十个搜索引擎聚合成一个接口的开源服务。程序里已内置 `searx` 适配器,
在 **设置 → SearXNG 地址** 填实例地址即可启用(默认留空不启用)。

> 我实测了 6 个公共实例(search.be / searxng.site / opnxng / priv.au / baresearch / tiekoetter):
> 要么关闭了 JSON 输出(返回 HTML)、要么 429 / 人机校验,**没有一个能直接当 API 用**。
> 所以需要用自己跑一个,官方推荐 Docker 一行:

```bash
docker run -d --name searxng -p 8888:8080 \
  -v "$PWD/searxng:/etc/searxng" searxng/searxng
```

然后:

1. 打开 `http://127.0.0.1:8888`,能搜就说明起来了
2. 编辑挂载出来的 `settings.yml`,确认 `search.formats` 里有 `json`:
   ```yaml
   search:
     formats: [html, json]
   ```
3. 如果实例所在网络也需要代理,在 `outgoing:` 里配 `proxies:` 指向 SteadyLink(10901)
4. 回到本程序设置里填 `http://127.0.0.1:8888`,勾选 SearXNG 来源

## 非公有图片的广度

"非公有"(授权未知 / 版权图)这一侧多了两条:

- **Bing 全量(未过滤)**:同一套 Bing 接口但不加版权筛选,结果量明显更大,标注"授权未知"。
  只在关闭安全模式时启用——这正是"看得多"和"用得合法"之间的开关。
- **SearXNG**:实例里配好 Bing / Google / Qwant / Brave 等引擎后,一次请求就能拿到十几家的图。

实测(查询"猫",全部模式):**40 条**,其中 Bing 10 + Bing 全量 10 + Wikimedia 10 + Openverse 10,
另有 ArtStation / 360 / Wallhaven / 芝加哥馆藏 各自返回但被相关性过滤。来源总数 **18 个**。

## 还想更广?按这个优先级加

| 优先级 | 目标 | 方式 | 代价 |
| --- | --- | --- | --- |
| 1 | Flickr | 官方 API(免费 Key) | 有逐张授权字段,量大 |
| 2 | SearXNG | 自建实例 | 一次聚合几十个引擎 |
| 3 | Yandex / Brave / Qwant | 官方 API(部分要 Key) | 需代理 |
| 4 | Imgur / Giphy / Tenor | 官方 API(Key) | 动图/梗图 |
| 5 | Reddit / DeviantArt / Pixiv | OAuth | 要写授权流程 |

反例(别浪费时间):Instagram、Pinterest、Behance、Tumblr 都没有可用的公开检索接口;
Google/Baidu/Sogou 的反爬会直接拒;Danbooru 系全在 Cloudflare 后面,除非上真浏览器内核。
## 浏览器内核:不用下载

程序里的 `browser.mjs` 直接驱动**你机器上已有的 Edge**(CDP 协议,Node 24 自带 WebSocket,零依赖)。

- 第一次用到时会在后台拉起一个 Edge 实例(默认无头,可用 `IH_VISIBLE=1` 改成可见窗口)
- 它是给"必须执行 JS 才能拿数据"的站点准备的通用通道,不是给 DDG/Danbooru 用的

**只有想用 Playwright 自带 Chromium 时才需要下载**:

```bash
npm i -D playwright && npx playwright install chromium   # 约 130MB
```

实测结论:DDG 和 Danbooru 换成真浏览器内核(有头模式 + 反自动化参数)**依然过不去**——
DDG 仍返回 `202 challenge`,Danbooru 仍是 Cloudflare 人机校验页。
这是**出口 IP 信誉 + 行为判定**问题,不是"缺内核"。换一个住宅 IP 的节点才是解法。

## Flickr 接入

设置里填 **Flickr API Key**(免费申请)即可启用。Flickr 的价值是**逐张授权字段**:

| license | 含义 | 归到 |
| --- | --- | --- |
| 0 | All Rights Reserved | restricted |
| 1–3 | CC BY-NC / NC-SA / NC-ND | restricted |
| 4–6 | CC BY / BY-SA / BY-ND | cc |
| 7–8 | No known copyright / 美国政府 | pd |
| 9–10 | CC0 / Public Domain Mark | pd |

所以它在**安全模式下也能用**,而且能给每张图打准确的授权档位。
没填 Key 时该来源直接跳过并提示"未配置 Flickr Key"。

## 已知问题的实际结论

| 问题 | 状态 | 结论 |
| --- | --- | --- |
| 博物馆接口偶发超时/JSON 截断 | ✅ 已修 | 统一加了 3 次退避重试,cleveland 7.5s → 2.5s 稳定 |
| Pixiv/Danbooru 站点定向返回垃圾 | ✅ 已修 | 加域名校验,宁可为 0 也不混脏数据;默认关闭 |
| DDG 202 | ❌ 无法用代码修 | 换浏览器内核也无效,是 IP 信誉问题 |
| Danbooru Cloudflare | ❌ 同上 | 同一出口 IP 被判为自动化 |
| 公共 SearXNG 实例 | ❌ 不可用 | 6 个实例全部关 JSON / 429 / 人机校验 |
| 本地装 SearXNG | ⚠️ 未完成 | pip 走代理拉包超时,用 Docker 或 git clone 更稳 |

# ImageHunter 3.3 验收报告

生成时间:2026-12-05 · Node v24.19.0 · DeepSeek deepseek-chat(真实) + 本地 mock

## 一、按阶段区分(不把一段完成当成全部完成)

| 阶段 | 状态 | 证据 |
| --- | --- | --- |
| 系统提示词已编写 | 是 | `ai/prompts/search-agent.system.md» |
| AI 已被调用 | 是(真实 DeepSeek) | ai_runs/ai_usage 中 run_e263d0fc-7fc,2 次调用 |
| AI 已发起搜索动作 | 是 | 4 条查询(image/web)由模型生成 |
| 搜索工具真实执行 | 是 | Bing 图片/Bing 网页真实返回;ddg-web 失败已回传 |
| AI 分析真实结果 | 是 | 22 候选 → 4 accept / 2 pending / 16 reject,summary 说明失败原因 |
| 候选 ID → URL 经准入审查 | 是 | accepted 四条均为真实来源页,经实体证据/排除复核 |
| 图片实际下载 | 否(本次真实验证未跑爬虫) | 需另行建任务采集 |
| 人工标注准确率(P@K/NDCG) | 未执行 | 无标注集,不虚报 |

## 二、自动化测试

| 层级 | 内容 | 结果 |
| --- | --- | --- |
| 单元 | 协议解析、Bing/DuckDuckGo 解析、Bing 跳转解包 | 通过 |
| 集成(mock AI) | 多轮 search→inspect→finish、虚构 ID、预算收尾、非法 JSON、任务级 usage | 通过 |
| 集成(mock AI + 真实 DB) | NL create 使用 agent 结果、轨迹落库、准入状态 | 通过 |
| 全量回归 | `npm test» | **78 通过 / 0 失败** |

## 三、真实运行记录

- 模型:deepseek-chat(用户已配置,`lastStatus=ok»)
- 需求:`伊蕾娜 插画,不要 cosplay»
- 预算:2 轮 / 4 搜索 / 0 检查 / 12000 tokens
- 结果:done;4 查询;22 候选;4 accept;2 pending;16 reject;8238 tokens
- 接受示例:
  - https://haowallpaper.com/forumDetails/20126914951730240
  - https://haowallpaper.com/homeViewLook/20114660475491904
  - https://bizhi.cheetahfun.com/dn/pd786380.html
  - https://haowallpaper.com/homeViewLook/20113784947299904
- 失败:ddg-web 请求失败,AI 在 summary 中如实记录;bing-web 中文分词噪声大

## 四、未验证 / 已知限制

1. 真实运行未继续爬取与下载,因此「最终图片有效率」未测。
2. 人工标注的 Source/Image Precision@K、Recall@K、NDCG@K 未执行。
3. 图片仍按文本+元数据筛选,没有视觉识别。
4. 仅返回图片直链的结果被丢弃,可能损失召回。
5. AI 成本与轮次正相关,默认预算偏保守。
6. 登录会话管理未实现(3.1 已声明)。

## 五、复现

```bash
npm test        # 78 项
npm start       # http://127.0.0.1:8787
```
在智能采集页可调轮次/查询/检查/Token 预算;任务详情「AI 搜索轨迹」可查看每轮动作与消耗。

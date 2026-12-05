/**
 * 任务阶段定义(3.4)
 *
 * 任务整体状态(status)回答"任务处于什么生命周期";
 * 当前阶段(stage)回答"现在具体在做哪一步"。
 * 两者分开持久化,前端才能显示真实进度,而不是一个笼统的 RUNNING。
 */

export const TASK_STAGE = {
  CREATED: 'created',
  INTAKE: 'intake',
  INTENT: 'intent',
  AGENT_PLANNING: 'agent-planning',
  SEARCH: 'search',
  CANDIDATES: 'candidates',
  INSPECT: 'inspect',
  REFINE: 'refine',
  SOURCE_REVIEW: 'source-review',
  CRAWL: 'crawl',
  EXTRACT: 'extract',
  FILTER: 'filter',
  DOWNLOAD: 'download',
  DONE: 'done',
  NO_SOURCES: 'no-sources',
  NO_IMAGES: 'no-images',
  REVIEW: 'review',
  PAUSED: 'paused',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
}

export const STAGE_LABEL = {
  created: '已创建',
  intake: '需求解析',
  intent: '条件确认',
  'agent-planning': 'AI 搜索规划',
  search: '搜索执行',
  candidates: '候选整理',
  inspect: '网页验证',
  refine: '查询调整',
  'source-review': '来源审核',
  crawl: '爬虫采集',
  extract: '图片提取',
  filter: '图片筛选',
  download: '图片下载',
  done: '已完成',
  'no-sources': '没有合格来源',
  'no-images': '没有有效图片',
  review: '等待人工复核',
  paused: '已暂停',
  cancelled: '已取消',
  failed: '执行失败',
  interrupted: '服务中断',
}

/** AI 搜索流水线阶段:这些阶段在服务重启后无法从中间恢复,需要重新执行 */
export const AI_STAGES = new Set([
  TASK_STAGE.INTAKE, TASK_STAGE.INTENT, TASK_STAGE.AGENT_PLANNING, TASK_STAGE.SEARCH,
  TASK_STAGE.CANDIDATES, TASK_STAGE.INSPECT, TASK_STAGE.REFINE, TASK_STAGE.SOURCE_REVIEW,
])

/** 爬虫流水线阶段:页面队列可持久化,重启后可以续跑 */
export const CRAWL_STAGES = new Set([
  TASK_STAGE.CRAWL, TASK_STAGE.EXTRACT, TASK_STAGE.FILTER, TASK_STAGE.DOWNLOAD,
])

export const TERMINAL_STAGES = new Set([
  TASK_STAGE.DONE, TASK_STAGE.NO_SOURCES, TASK_STAGE.NO_IMAGES,
  TASK_STAGE.CANCELLED, TASK_STAGE.FAILED,
])

export function stageLabel(stage) {
  return STAGE_LABEL[stage] || stage || '未知阶段'
}

export function isAiStage(stage) { return AI_STAGES.has(stage) }
export function isCrawlStage(stage) { return CRAWL_STAGES.has(stage) }
export function isTerminalStage(stage) { return TERMINAL_STAGES.has(stage) }

/** 阶段被记录时的状态 */
export const STAGE_STATUS = {
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  SKIPPED: 'skipped',
  PAUSED: 'paused',
  INTERRUPTED: 'interrupted',
}

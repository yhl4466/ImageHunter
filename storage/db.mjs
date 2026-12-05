import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import fs from 'node:fs'

/**
 * SQLite 封装:自动初始化、版本迁移、外键与索引。
 * 使用 Node 24 内置 node:sqlite,不引入第三方原生依赖。
 */

export const MIGRATIONS = [
  {
    version: 1,
    up(db) {
      db.exec('CREATE TABLE tasks (\n' +
        "  id TEXT PRIMARY KEY,\n" +
        '  name TEXT NOT NULL,\n' +
        "  mode TEXT NOT NULL,\n" +
        "  status TEXT NOT NULL DEFAULT 'CREATED',\n" +
        "  config TEXT NOT NULL DEFAULT '{}',\n" +
        "  stats TEXT NOT NULL DEFAULT '{}',\n" +
        '  created_at TEXT NOT NULL,\n' +
        '  started_at TEXT,\n' +
        '  completed_at TEXT,\n' +
        '  updated_at TEXT NOT NULL,\n' +
        '  error_message TEXT\n' +
        ')')

      db.exec('CREATE TABLE urls (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  task_id TEXT NOT NULL,\n' +
        '  url TEXT NOT NULL,\n' +
        '  normalized_url TEXT NOT NULL,\n' +
        '  domain TEXT NOT NULL DEFAULT \'\',\n' +
        '  parent_url TEXT,\n' +
        '  depth INTEGER NOT NULL DEFAULT 0,\n' +
        '  priority INTEGER NOT NULL DEFAULT 50,\n' +
        '  status TEXT NOT NULL DEFAULT \'pending\',\n' +
        '  retry_count INTEGER NOT NULL DEFAULT 0,\n' +
        '  discovered_at TEXT,\n' +
        '  fetched_at TEXT,\n' +
        '  next_at INTEGER NOT NULL DEFAULT 0,\n' +
        '  error_message TEXT,\n' +
        '  UNIQUE(task_id, normalized_url),\n' +
        '  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE\n' +
        ')')

      db.exec('CREATE TABLE assets (\n' +
        '  id TEXT PRIMARY KEY,\n' +
        '  task_id TEXT,\n' +
        '  image_url TEXT NOT NULL,\n' +
        '  local_path TEXT,\n' +
        '  source_page TEXT,\n' +
        '  source_domain TEXT,\n' +
        '  sha256 TEXT,\n' +
        '  phash TEXT,\n' +
        '  width INTEGER,\n' +
        '  height INTEGER,\n' +
        '  format TEXT,\n' +
        '  mime_type TEXT,\n' +
        '  file_size INTEGER,\n' +
        "  license_status TEXT NOT NULL DEFAULT 'unknown',\n" +
        "  license_evidence TEXT NOT NULL DEFAULT '[]',\n" +
        '  discovered_at TEXT,\n' +
        '  downloaded_at TEXT,\n' +
        "  extra TEXT NOT NULL DEFAULT '{}',\n" +
        '  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE\n' +
        ')')

      db.exec('CREATE TABLE crawl_logs (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  task_id TEXT,\n' +
        '  url TEXT,\n' +
        '  level TEXT NOT NULL DEFAULT \'info\',\n' +
        '  event_type TEXT,\n' +
        '  message TEXT,\n' +
        '  created_at TEXT NOT NULL\n' +
        ')')

      db.exec('CREATE TABLE sources (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  domain TEXT NOT NULL UNIQUE,\n' +
        '  robots_status TEXT,\n' +
        '  last_crawled_at TEXT,\n' +
        '  total_pages INTEGER NOT NULL DEFAULT 0,\n' +
        '  total_assets INTEGER NOT NULL DEFAULT 0\n' +
        ')')

      db.exec('CREATE INDEX idx_urls_task_status ON urls(task_id, status)')
      db.exec('CREATE INDEX idx_urls_task_domain ON urls(task_id, domain)')
      db.exec('CREATE INDEX idx_assets_task ON assets(task_id)')
      db.exec('CREATE INDEX idx_assets_sha ON assets(sha256)')
      db.exec('CREATE INDEX idx_assets_phash ON assets(phash)')
      db.exec('CREATE INDEX idx_logs_task_time ON crawl_logs(task_id, created_at)')
    },
  },
  {
    version: 2,
    up(db) {
      db.exec('ALTER TABLE assets ADD COLUMN download_status TEXT NOT NULL DEFAULT \'none\'')
      db.exec('CREATE INDEX idx_assets_download ON assets(download_status)')
    },
  },
  {
    version: 3,
    up(db) {
      // 3.0:自然语言任务与 AI 配置
      db.exec('ALTER TABLE tasks ADD COLUMN prompt TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN intent TEXT')
      db.exec('ALTER TABLE assets ADD COLUMN relevance REAL')
      db.exec('ALTER TABLE assets ADD COLUMN quality REAL')
      db.exec('ALTER TABLE assets ADD COLUMN source_score REAL')
      db.exec('ALTER TABLE assets ADD COLUMN intent_match TEXT')
      db.exec('ALTER TABLE assets ADD COLUMN filtered_reason TEXT')
      db.exec('CREATE TABLE ai_providers (\n' +
        '  id TEXT PRIMARY KEY,\n' +
        '  name TEXT NOT NULL,\n' +
        "  kind TEXT NOT NULL DEFAULT 'cloud',\n" +
        '  base_url TEXT NOT NULL,\n' +
        '  model TEXT NOT NULL,\n' +
        '  api_key_enc TEXT,\n' +
        '  enabled INTEGER NOT NULL DEFAULT 1,\n' +
        '  is_default INTEGER NOT NULL DEFAULT 0,\n' +
        '  temperature REAL NOT NULL DEFAULT 0.2,\n' +
        '  timeout_ms INTEGER NOT NULL DEFAULT 30000,\n' +
        '  last_status TEXT,\n' +
        '  last_checked_at TEXT,\n' +
        "  meta TEXT NOT NULL DEFAULT '{}',\n" +
        '  created_at TEXT NOT NULL,\n' +
        '  updated_at TEXT NOT NULL\n' +
        ')')
      db.exec('CREATE TABLE ai_usage (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  provider_id TEXT,\n' +
        '  purpose TEXT,\n' +
        '  ok INTEGER NOT NULL DEFAULT 1,\n' +
        '  prompt_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  completion_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  latency_ms INTEGER NOT NULL DEFAULT 0,\n' +
        '  error TEXT,\n' +
        '  created_at TEXT NOT NULL\n' +
        ')')
      db.exec('CREATE TABLE ai_cache (\n' +
        '  key TEXT PRIMARY KEY,\n' +
        '  value TEXT NOT NULL,\n' +
        '  created_at TEXT NOT NULL,\n' +
        '  expires_at INTEGER NOT NULL DEFAULT 0\n' +
        ')')
      db.exec('CREATE TABLE discoveries (\n' +
        '  id TEXT PRIMARY KEY,\n' +
        '  task_id TEXT,\n' +
        '  prompt TEXT,\n' +
        '  domain TEXT NOT NULL,\n' +
        '  url TEXT,\n' +
        "  kind TEXT NOT NULL DEFAULT 'search',\n" +
        '  score REAL NOT NULL DEFAULT 0,\n' +
        "  reason TEXT NOT NULL DEFAULT '{}',\n" +
        '  created_at TEXT NOT NULL,\n' +
        '  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE\n' +
        ')')
      db.exec('CREATE INDEX idx_discoveries_task ON discoveries(task_id)')
      db.exec('CREATE INDEX idx_assets_relevance ON assets(relevance)')
      db.exec('CREATE INDEX idx_ai_usage_time ON ai_usage(created_at)')
    },
  },
  {
    version: 4,
    up(db) {
      // 3.1:可解释评分与低置信标记
      db.exec('ALTER TABLE assets ADD COLUMN confidence REAL')
      db.exec('ALTER TABLE assets ADD COLUMN score_breakdown TEXT')
      db.exec('ALTER TABLE assets ADD COLUMN review_flag TEXT')
      db.exec('CREATE INDEX idx_assets_review ON assets(review_flag)')
    },
  },
  {
    version: 5,
    up(db) {
      // 3.2:候选来源溯源与准入状态
      db.exec('ALTER TABLE discoveries ADD COLUMN engine TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN query TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN rank INTEGER')
      db.exec('ALTER TABLE discoveries ADD COLUMN title TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN snippet TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN status TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN relevance REAL')
      db.exec('CREATE INDEX idx_discoveries_status ON discoveries(task_id, status)')
    },
  },
  {
    version: 6,
    up(db) {
      // 3.3:任务级 AI 调用轨迹
      db.exec('ALTER TABLE ai_usage ADD COLUMN task_id TEXT')
      db.exec('ALTER TABLE ai_usage ADD COLUMN stage TEXT')
      db.exec('ALTER TABLE ai_usage ADD COLUMN round INTEGER')
      db.exec('ALTER TABLE ai_usage ADD COLUMN cached INTEGER NOT NULL DEFAULT 0')
      db.exec('CREATE TABLE ai_runs (\n' +
        '  id TEXT PRIMARY KEY,\n' +
        '  task_id TEXT,\n' +
        "  status TEXT NOT NULL DEFAULT 'running',\n" +
        '  mode TEXT,\n' +
        '  rounds INTEGER NOT NULL DEFAULT 0,\n' +
        '  searches INTEGER NOT NULL DEFAULT 0,\n' +
        '  inspects INTEGER NOT NULL DEFAULT 0,\n' +
        '  prompt_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  completion_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  provider_id TEXT,\n' +
        '  model TEXT,\n' +
        '  summary TEXT,\n' +
        '  limitations TEXT,\n' +
        '  error TEXT,\n' +
        '  started_at TEXT NOT NULL,\n' +
        '  finished_at TEXT\n' +
        ')')
      db.exec('CREATE TABLE ai_steps (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  run_id TEXT NOT NULL,\n' +
        '  round INTEGER NOT NULL DEFAULT 0,\n' +
        '  stage TEXT,\n' +
        '  action TEXT,\n' +
        '  ok INTEGER NOT NULL DEFAULT 1,\n' +
        '  request TEXT,\n' +
        '  response TEXT,\n' +
        '  candidates INTEGER NOT NULL DEFAULT 0,\n' +
        '  prompt_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  completion_tokens INTEGER NOT NULL DEFAULT 0,\n' +
        '  latency_ms INTEGER NOT NULL DEFAULT 0,\n' +
        '  cached INTEGER NOT NULL DEFAULT 0,\n' +
        '  error TEXT,\n' +
        '  created_at TEXT NOT NULL\n' +
        ')')
      db.exec('CREATE INDEX idx_ai_runs_task ON ai_runs(task_id)')
      db.exec('CREATE INDEX idx_ai_steps_run ON ai_steps(run_id)')
      db.exec('CREATE INDEX idx_ai_usage_task ON ai_usage(task_id)')
    },
  },
  {
    version: 7,
    up(db) {
      // 3.4:任务阶段 + 活动持久化 + AI 调用链 + 候选证据
      db.exec('ALTER TABLE tasks ADD COLUMN stage TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN stage_status TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN stage_started_at TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN stage_updated_at TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN run_id TEXT')
      db.exec('ALTER TABLE tasks ADD COLUMN fallback_reason TEXT')

      db.exec('CREATE TABLE task_activities (\n' +
        '  id INTEGER PRIMARY KEY AUTOINCREMENT,\n' +
        '  task_id TEXT,\n' +
        '  run_id TEXT,\n' +
        '  stage TEXT,\n' +
        '  type TEXT NOT NULL,\n' +
        '  status TEXT,\n' +
        '  message TEXT,\n' +
        '  object_id TEXT,\n' +
        '  duration_ms INTEGER,\n' +
        '  ok INTEGER,\n' +
        '  error TEXT,\n' +
        '  data TEXT,\n' +
        '  created_at TEXT NOT NULL\n' +
        ')')
      db.exec('CREATE INDEX idx_activities_task_id ON task_activities(task_id, id)')
      db.exec('CREATE INDEX idx_activities_type ON task_activities(task_id, type)')
      db.exec('CREATE INDEX idx_activities_stage ON task_activities(task_id, stage)')

      db.exec('ALTER TABLE ai_usage ADD COLUMN run_id TEXT')
      db.exec('ALTER TABLE ai_steps ADD COLUMN tool_input TEXT')
      db.exec('ALTER TABLE ai_steps ADD COLUMN tool_result TEXT')
      db.exec('ALTER TABLE ai_steps ADD COLUMN raw_response TEXT')
      db.exec('ALTER TABLE ai_runs ADD COLUMN prompt_version TEXT')
      db.exec('ALTER TABLE ai_runs ADD COLUMN prompt_hash TEXT')
      db.exec('ALTER TABLE ai_runs ADD COLUMN outcome TEXT')

      db.exec('ALTER TABLE discoveries ADD COLUMN image_url TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN image_meta TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN evidence TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN inspected TEXT')
      db.exec('CREATE INDEX idx_activities_run ON task_activities(run_id, id)')
    },
  },
  {
    version: 8,
    up(db) {
      // 3.4.1:逐候选保存 AI 原始决策 / 本地决策 / 最终状态 / 决策链
      db.exec('ALTER TABLE discoveries ADD COLUMN ai_decision TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN local_decision TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN final_status TEXT')
      db.exec('ALTER TABLE discoveries ADD COLUMN decision_trace TEXT')
    },
  },
]

export function currentVersion(db) {
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
  return row && row.v ? Number(row.v) : 0
}

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
  let v = currentVersion(db)
  for (const m of MIGRATIONS) {
    if (m.version <= v) continue
    db.exec('BEGIN')
    try {
      m.up(db)
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(m.version, new Date().toISOString())
      db.exec('COMMIT')
      v = m.version
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return v
}

/**
 * 打开(必要时创建)数据库文件。
 * 传 ':memory:' 得到内存库(测试用)。
 */
export function openDb(file) {
  const target = file || path.join(process.cwd(), 'data', 'imagehunter.db')
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true })
  const db = new DatabaseSync(target)
  try { db.exec('PRAGMA journal_mode = WAL') } catch { /* 内存库不支持 */ }
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

export function tx(db, fn) {
  db.exec('BEGIN')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  }
}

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

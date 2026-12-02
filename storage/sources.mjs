export class SourceStore {
  constructor(db) { this.db = db }

  touch(domain, patch) {
    const now = new Date().toISOString()
    const p = patch || {}
    this.db.prepare(
      'INSERT INTO sources (domain, robots_status, last_crawled_at, total_pages, total_assets) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(domain) DO UPDATE SET robots_status = COALESCE(excluded.robots_status, sources.robots_status), ' +
      'last_crawled_at = COALESCE(excluded.last_crawled_at, sources.last_crawled_at), ' +
      'total_pages = sources.total_pages + ?, total_assets = sources.total_assets + ?'
    ).run(String(domain), p.robotsStatus || null, p.lastCrawledAt || now,
      Number(p.pages) || 0, Number(p.assets) || 0, Number(p.pages) || 0, Number(p.assets) || 0)
  }

  list(limit) {
    return this.db.prepare('SELECT * FROM sources ORDER BY last_crawled_at DESC LIMIT ?')
      .all(Math.min(500, Number(limit) || 100))
      .map((r) => ({
        domain: r.domain, robotsStatus: r.robots_status, lastCrawledAt: r.last_crawled_at,
        totalPages: Number(r.total_pages), totalAssets: Number(r.total_assets),
      }))
  }
}

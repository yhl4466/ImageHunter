/**
 * URL Frontier:待访问/进行中/已访问/失败/延迟重试/已过滤六态队列。
 * 存储可注入:persist 适配器负责落库(见 storage/sqlite-store.mjs),
 * 内存侧只做调度,保证 claim 的原子性与优先级。
 */

export const URL_STATUS = {
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  SKIPPED: 'skipped',
  FILTERED: 'filtered',
}

let nextId = 1

export class Frontier {
  constructor(opts) {
    const o = opts || {}
    this.taskId = o.taskId || 'default'
    this.persist = o.persist || null
    this.maxRetries = o.maxRetries == null ? 2 : o.maxRetries
    this.maxQueue = o.maxQueue || 20000
    this.rows = new Map()
    this.pending = [] // 按 (priority desc, id asc) 排序,优先级数字大者先抓
    this.byNormalized = new Map()
    this.counters = { discovered: 0, fetched: 0, failed: 0, skipped: 0, filtered: 0 }
    this.onError = o.onError || null
  }

  async hydrate(rows) {
    for (const r of rows || []) {
      const row = Object.assign({}, r)
      row.id = row.id || nextId++
      if (row.id >= nextId) nextId = row.id + 1
      if (!this.rows.has(row.id)) {
        this.rows.set(row.id, row)
        if (row.normalizedUrl) this.byNormalized.set(row.normalizedUrl, row.id)
        this.counters.discovered += 1
        if (row.status === URL_STATUS.PENDING) this.enqueue(row.id)
      }
    }
  }

  get size() { return this.rows.size }

  /** 队列是否已满(防止无限增长) */
  isFull() { return this.pending.length >= this.maxQueue }

  _persist(op, id, patch) {
    if (!this.persist) return Promise.resolve()
    const p = op === 'insert' ? this.persist.insert(this.rows.get(id)) : this.persist.update(id, patch)
    return Promise.resolve(p).catch((err) => {
      if (this.onError) this.onError(err)
    })
  }

  _insertSorted(id) {
    const row = this.rows.get(id)
    const prio = row.priority || 0
    let lo = 0
    let hi = this.pending.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const other = this.rows.get(this.pending[mid])
      const op = other.priority || 0
      if (op > prio || (op === prio && other.id < id)) lo = mid + 1
      else hi = mid
    }
    this.pending.splice(lo, 0, id)
  }

  enqueue(id) {
    if (!this.pending.includes(id)) this._insertSorted(id)
  }

  /**
   * 新增一个 URL;已存在则返回 { inserted:false, id }。
   */
  async add({ url, normalizedUrl, parentUrl, depth, priority, domain }) {
    const key = normalizedUrl || url
    if (!key) return { inserted: false, reason: 'empty' }
    if (this.byNormalized.has(key)) return { inserted: false, id: this.byNormalized.get(key), reason: 'duplicate' }
    this._adding = this._adding || new Set()
    if (this._adding.has(key)) return { inserted: false, reason: 'duplicate' }
    this._adding.add(key)
    const row = {
      taskId: this.taskId,
      url,
      normalizedUrl: key,
      domain: domain || '',
      parentUrl: parentUrl || '',
      depth: depth || 0,
      priority: priority == null ? 50 : priority,
      status: URL_STATUS.PENDING,
      retryCount: 0,
      error: null,
      discoveredAt: new Date().toISOString(),
      fetchedAt: null,
      nextAt: 0,
    }
    let id
    try {
      id = this.persist ? await this.persist.insert(row) : nextId++
    } finally {
      this._adding.delete(key)
    }
    row.id = id
    if (id >= nextId) nextId = id + 1
    this.rows.set(id, row)
    this.byNormalized.set(key, id)
    this.counters.discovered += 1
    this.enqueue(id)
    return { inserted: true, id }
  }

  /**
   * 取出一批待抓 URL。
   * canClaim(row) 返回 false 时跳过(用于域名并发/深度预算)。
   */
  claim(max, canClaim) {
    const out = []
    const now = Date.now()
    const skipped = []
    for (let i = 0; i < this.pending.length && out.length < max; i++) {
      const id = this.pending[i]
      const row = this.rows.get(id)
      if (!row || row.status !== URL_STATUS.PENDING) { skipped.push(i); continue }
      if (row.nextAt && row.nextAt > now) { skipped.push(i); continue }
      if (canClaim && !canClaim(row)) { skipped.push(i); continue }
      row.status = URL_STATUS.RUNNING
      row.fetchedAt = new Date().toISOString()
      out.push(row)
      skipped.push(i)
      this._persist('update', id, { status: URL_STATUS.RUNNING, fetchedAt: row.fetchedAt })
    }
    for (let k = skipped.length - 1; k >= 0; k--) this.pending.splice(skipped[k], 1)
    return out
  }

  async done(id, patch) {
    const row = this.rows.get(id)
    if (!row) return
    row.status = URL_STATUS.DONE
    row.error = null
    this.counters.fetched += 1
    await this._persist('update', id, Object.assign({ status: URL_STATUS.DONE, error: null }, patch || {}))
  }

  async skip(id, reason) {
    const row = this.rows.get(id)
    if (!row) return
    row.status = URL_STATUS.SKIPPED
    row.error = reason || null
    this.counters.skipped += 1
    await this._persist('update', id, { status: URL_STATUS.SKIPPED, error: row.error })
  }

  async filter(id, reason) {
    const row = this.rows.get(id)
    if (!row) return
    row.status = URL_STATUS.FILTERED
    row.error = reason || null
    this.counters.filtered += 1
    await this._persist('update', id, { status: URL_STATUS.FILTERED, error: row.error })
  }

  /** 失败:未达重试上限则指数退避后回队列,否则终态 failed */
  async fail(id, error, retryAfterMs) {
    const row = this.rows.get(id)
    if (!row) return
    row.error = String(error || 'unknown').slice(0, 300)
    row.retryCount = (row.retryCount || 0) + 1
    if (row.retryCount <= this.maxRetries) {
      row.status = URL_STATUS.PENDING
      const backoff = retryAfterMs != null ? retryAfterMs : Math.min(30000, 1000 * Math.pow(2, row.retryCount - 1) + Math.random() * 250)
      row.nextAt = Date.now() + backoff
      this.enqueue(id)
      await this._persist('update', id, { status: URL_STATUS.PENDING, retryCount: row.retryCount, error: row.error, nextAt: row.nextAt })
    } else {
      row.status = URL_STATUS.FAILED
      this.counters.failed += 1
      await this._persist('update', id, { status: URL_STATUS.FAILED, retryCount: row.retryCount, error: row.error })
    }
  }

  stats() {
    const byDomain = {}
    let pending = 0
    let running = 0
    for (const row of this.rows.values()) {
      if (row.status === URL_STATUS.PENDING) pending += 1
      if (row.status === URL_STATUS.RUNNING) running += 1
      const d = row.domain || '-'
      byDomain[d] = byDomain[d] || { total: 0, pending: 0, done: 0, failed: 0 }
      byDomain[d].total += 1
      if (row.status === URL_STATUS.PENDING) byDomain[d].pending += 1
      if (row.status === URL_STATUS.DONE) byDomain[d].done += 1
      if (row.status === URL_STATUS.FAILED) byDomain[d].failed += 1
    }
    return {
      total: this.rows.size,
      pending,
      running,
      done: this.counters.fetched,
      failed: this.counters.failed,
      skipped: this.counters.skipped,
      filtered: this.counters.filtered,
      discovered: this.counters.discovered,
      byDomain,
    }
  }
}

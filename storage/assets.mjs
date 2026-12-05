import crypto from 'node:crypto'

function assetId(taskId, imageUrl) {
  return crypto.createHash('sha1').update(String(taskId || '') + '|' + String(imageUrl || '')).digest('hex').slice(0, 20)
}

function rowToAsset(r) {
  if (!r) return null
  let evidence = []
  try { evidence = JSON.parse(r.license_evidence || '[]') } catch { evidence = [] }
  let extra = {}
  try { extra = JSON.parse(r.extra || '{}') } catch { extra = {} }
  return {
    id: r.id,
    taskId: r.task_id,
    imageUrl: r.image_url,
    localPath: r.local_path,
    sourcePage: r.source_page,
    sourceDomain: r.source_domain,
    sha256: r.sha256,
    phash: r.phash,
    width: r.width,
    height: r.height,
    format: r.format,
    mimeType: r.mime_type,
    fileSize: r.file_size,
    licenseStatus: r.license_status,
    licenseEvidence: evidence,
    discoveredAt: r.discovered_at,
    downloadedAt: r.downloaded_at,
    downloadStatus: r.download_status || 'none',
    relevance: r.relevance == null ? null : Number(r.relevance),
    quality: r.quality == null ? null : Number(r.quality),
    sourceScore: r.source_score == null ? null : Number(r.source_score),
    intentMatch: r.intent_match ? (() => { try { return JSON.parse(r.intent_match) } catch { return null } })() : null,
    filteredReason: r.filtered_reason || null,
    confidence: r.confidence == null ? null : Number(r.confidence),
    scoreBreakdown: r.score_breakdown ? (() => { try { return JSON.parse(r.score_breakdown) } catch { return null } })() : null,
    reviewFlag: r.review_flag || null,
    extra,
  }
}

const SORTABLE = {
  newest: 'discovered_at DESC',
  oldest: 'discovered_at ASC',
  largest: 'file_size DESC',
  widest: 'width DESC',
}

export class AssetStore {
  constructor(db) { this.db = db }

  upsert(asset) {
    const id = asset.id || assetId(asset.taskId, asset.imageUrl)
    this.db.prepare(
      'INSERT INTO assets (id, task_id, image_url, source_page, source_domain, width, height, format, mime_type, file_size, ' +
      'license_status, license_evidence, discovered_at, extra, relevance, quality, source_score, intent_match, filtered_reason, confidence, score_breakdown, review_flag) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET width = COALESCE(excluded.width, assets.width), height = COALESCE(excluded.height, assets.height), ' +
      'file_size = COALESCE(excluded.file_size, assets.file_size), mime_type = COALESCE(excluded.mime_type, assets.mime_type), ' +
      'relevance = COALESCE(excluded.relevance, assets.relevance), quality = COALESCE(excluded.quality, assets.quality), ' +
      'source_score = COALESCE(excluded.source_score, assets.source_score), intent_match = COALESCE(excluded.intent_match, assets.intent_match), ' +
      'filtered_reason = COALESCE(excluded.filtered_reason, assets.filtered_reason), ' +
      'confidence = COALESCE(excluded.confidence, assets.confidence), score_breakdown = COALESCE(excluded.score_breakdown, assets.score_breakdown), ' +
      'review_flag = COALESCE(excluded.review_flag, assets.review_flag)'
    ).run(
      id, asset.taskId || null, asset.imageUrl, asset.sourcePage || null, asset.sourceDomain || null,
      asset.width || null, asset.height || null, asset.format || null, asset.mimeType || null,
      asset.fileSize || null, asset.licenseStatus || 'unknown',
      JSON.stringify(asset.licenseEvidence || []), asset.discoveredAt || new Date().toISOString(),
      JSON.stringify(asset.extra || {}),
      asset.relevance == null ? null : Number(asset.relevance),
      asset.quality == null ? null : Number(asset.quality),
      asset.sourceScore == null ? null : Number(asset.sourceScore),
      asset.intentMatch ? JSON.stringify(asset.intentMatch) : null,
      asset.filteredReason || null,
      asset.confidence == null ? null : Number(asset.confidence),
      asset.scoreBreakdown ? JSON.stringify(asset.scoreBreakdown) : null,
      asset.reviewFlag || null
    )
    return id
  }

  get(id) {
    return rowToAsset(this.db.prepare('SELECT * FROM assets WHERE id = ?').get(String(id)))
  }

  _where(o, ignoreStatus) {
    const where = []
    const params = []
    if (o.taskId) { where.push('task_id = ?'); params.push(String(o.taskId)) }
    if (o.q) { where.push('(image_url LIKE ? OR source_page LIKE ? OR local_path LIKE ?)'); const q = '%' + o.q + '%'; params.push(q, q, q) }
    if (o.minWidth) { where.push('width >= ?'); params.push(Number(o.minWidth)) }
    if (o.minHeight) { where.push('height >= ?'); params.push(Number(o.minHeight)) }
    if (o.maxBytes) { where.push('file_size <= ?'); params.push(Number(o.maxBytes)) }
    if (o.format) { where.push('UPPER(format) = ?'); params.push(String(o.format).toUpperCase()) }
    if (o.domain) { where.push('source_domain = ?'); params.push(String(o.domain)) }
    if (o.downloaded === true) where.push("download_status = 'done'")
    if (o.downloaded === false) where.push("download_status <> 'done'")
    if (o.withHash === true) where.push('sha256 IS NOT NULL')
    if (o.minRelevance) { where.push('COALESCE(relevance, 0) >= ?'); params.push(Number(o.minRelevance)) }
    if (!ignoreStatus) {
      if (o.passedOnly) where.push("filtered_reason IS NULL AND (review_flag IS NULL OR review_flag = '')")
      if (o.filteredOnly) where.push("filtered_reason IS NOT NULL AND (review_flag IS NULL OR review_flag = '')")
      if (o.reviewFlag) { where.push('review_flag = ?'); params.push(String(o.reviewFlag)) }
    }
    return { where, params }
  }

  /** 通过 / 待复核 / 被过滤 的分布(不受状态筛选影响),用于界面说明 */
  statusCounts(opts) {
    const { where, params } = this._where(opts || {}, true)
    const sql = 'SELECT COUNT(*) AS total, ' +
      "SUM(CASE WHEN filtered_reason IS NULL AND (review_flag IS NULL OR review_flag = '') THEN 1 ELSE 0 END) AS passed, " +
      "SUM(CASE WHEN review_flag = 'low-confidence' THEN 1 ELSE 0 END) AS review, " +
      "SUM(CASE WHEN filtered_reason IS NOT NULL AND (review_flag IS NULL OR review_flag = '') THEN 1 ELSE 0 END) AS filtered " +
      'FROM assets' + (where.length ? ' WHERE ' + where.join(' AND ') : '')
    const r = this.db.prepare(sql).get(...params)
    return { total: Number(r.total || 0), passed: Number(r.passed || 0), review: Number(r.review || 0), filtered: Number(r.filtered || 0) }
  }

  list(opts) {
    const o = opts || {}
    const { where, params } = this._where(o, false)
    const sql = 'SELECT * FROM assets' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY ' + (SORTABLE[o.sort] || SORTABLE.newest) + ' LIMIT ? OFFSET ?'
    params.push(Math.min(500, Number(o.limit) || 60), Math.max(0, Number(o.offset) || 0))
    const items = this.db.prepare(sql).all(...params).map(rowToAsset)
    const countSql = 'SELECT COUNT(*) AS n FROM assets' + (where.length ? ' WHERE ' + where.join(' AND ') : '')
    const total = Number(this.db.prepare(countSql).get(...params.slice(0, params.length - 2)).n)
    return { items, total }
  }

  setInspected(id, info) {
    this.db.prepare('UPDATE assets SET width = ?, height = ?, format = ?, mime_type = ?, file_size = ?, sha256 = ?, phash = ?, extra = ? WHERE id = ?')
      .run(info.width || null, info.height || null, info.format || null, info.mimeType || null,
        info.fileSize || null, info.sha256 || null, info.phash || null, JSON.stringify(info.extra || {}), String(id))
  }

  setDownloaded(id, info) {
    this.db.prepare("UPDATE assets SET local_path = ?, sha256 = COALESCE(?, sha256), file_size = COALESCE(?, file_size), downloaded_at = ?, download_status = 'done' WHERE id = ?")
      .run(info.localPath || null, info.sha256 || null, info.fileSize || null, new Date().toISOString(), String(id))
  }

  /** 用户反馈:related / unrelated,只记录不自动改评分 */
  setFeedback(id, relevant) {
    const row = this.get(id)
    if (!row) return null
    const extra = Object.assign({}, row.extra || {}, { feedback: relevant ? 'related' : 'unrelated', feedbackAt: new Date().toISOString() })
    this.db.prepare('UPDATE assets SET extra = ? WHERE id = ?').run(JSON.stringify(extra), String(id))
    return this.get(id)
  }

  setFiltered(id, reason) {
    this.db.prepare("UPDATE assets SET download_status = 'filtered', extra = ? WHERE id = ?")
      .run(JSON.stringify({ filteredReason: String(reason || '').slice(0, 200) }), String(id))
  }

  setDownloadFailed(id, message) {
    this.db.prepare("UPDATE assets SET download_status = 'failed', extra = ? WHERE id = ?")
      .run(JSON.stringify({ downloadError: String(message || '').slice(0, 300) }), String(id))
  }

  findBySha(sha) {
    return rowToAsset(this.db.prepare('SELECT * FROM assets WHERE sha256 = ? LIMIT 1').get(String(sha)))
  }

  findNearPhash(phash, maxDistance) {
    if (!phash) return []
    return this.db.prepare('SELECT * FROM assets WHERE phash IS NOT NULL AND length(phash) = ? LIMIT 2000')
      .all(String(phash).length).map(rowToAsset)
      .map((a) => ({ asset: a, distance: hammingHex(phash, a.phash) }))
      .filter((x) => x.distance <= (maxDistance == null ? 10 : maxDistance))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 50)
  }

  stats(taskId) {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN download_status='done' THEN 1 ELSE 0 END) AS downloaded, " +
      'SUM(CASE WHEN sha256 IS NOT NULL THEN 1 ELSE 0 END) AS hashed, COALESCE(SUM(file_size),0) AS bytes FROM assets' +
      (taskId ? ' WHERE task_id = ?' : '')
    ).get(...(taskId ? [String(taskId)] : []))
    return {
      total: Number(row.total || 0),
      downloaded: Number(row.downloaded || 0),
      hashed: Number(row.hashed || 0),
      bytes: Number(row.bytes || 0),
    }
  }

  delete(id) {
    return this.db.prepare('DELETE FROM assets WHERE id = ?').run(String(id)).changes
  }
}

export function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return 999
  let d = 0
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16)
    d += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1)
  }
  return d
}

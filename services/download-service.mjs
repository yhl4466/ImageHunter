import path from 'node:path'
import fs from 'node:fs'
import { downloadAsset } from '../core/downloader.mjs'

function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(label + ' 超时'), { code: 'TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

/** 质量筛选:返回 null 表示通过,否则返回不通过的说明 */
export function qualityVerdict(info, filters) {
  const f = filters || {}
  if (f.minWidth && info.width && info.width < f.minWidth) return '宽度 ' + info.width + ' < 下限 ' + f.minWidth
  if (f.minHeight && info.height && info.height < f.minHeight) return '高度 ' + info.height + ' < 下限 ' + f.minHeight
  if (f.maxFileSize && info.fileSize && info.fileSize > f.maxFileSize) return '体积 ' + info.fileSize + ' 超过上限'
  if (f.minFileSize && info.fileSize && info.fileSize < f.minFileSize) return '体积 ' + info.fileSize + ' 低于下限'
  if (Array.isArray(f.formats) && f.formats.length && info.format && f.formats.map((x) => String(x).toUpperCase()).indexOf(String(info.format).toUpperCase()) < 0) return '格式 ' + info.format + ' 不在允许列表'
  if (Array.isArray(f.formats) && f.formats.length && !info.format) return '无法识别格式'
  if (f.noAnimated && info.animated) return '不保留动图'
  return null
}
import { inspectBuffer } from '../core/inspector.mjs'
import { safeSlug } from '../core/downloader.mjs'

/**
 * 批量下载服务:并发受限、SHA-256 去重、写库、发事件。
 * 已下载的同一文件不会被重复写入;相同内容只保留一份。
 */
export class DownloadService {
  constructor(opts) {
    const o = opts || {}
    this.assets = o.assets
    this.fetcher = o.fetcher
    this.events = o.events
    this.tasks = o.tasks || null
    this.rootProvider = o.root || (() => path.join(process.cwd(), 'downloads', 'crawl'))
    this.concurrency = o.concurrency || 3
    this.maxBytes = o.maxBytes || 30 * 1024 * 1024
    this.queue = []
    this.active = 0
    this.onIdle = o.onIdle || null
    this.activeByTask = new Map()
    this.queuedByTask = new Map()
  }

  _inc(map, key) { if (!key) return; map.set(key, (map.get(key) || 0) + 1) }
  _dec(map, key) { if (!key) return; const n = (map.get(key) || 0) - 1; if (n > 0) map.set(key, n); else map.delete(key) }
  _notifyIdle(taskId) {
    if (!taskId || !this.onIdle) return
    if (this.activeByTask.get(taskId) || this.queuedByTask.get(taskId)) return
    try { this.onIdle(taskId) } catch { /* ignore */ }
  }

  /** 后台排队下载(自动下载用),最多 concurrency 个并发 */
  queueDownload(id, opts) {
    const o = opts || {}
    this._inc(this.queuedByTask, o.taskId)
    this.queue.push([id, o])
    this._pump()
  }

  _pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const [id, o] = this.queue.shift()
      const taskId = o && o.taskId
      this._dec(this.queuedByTask, taskId)
      this._inc(this.activeByTask, taskId)
      this.active += 1
      this.downloadOne(id, o).catch(() => {}).finally(() => {
        this.active -= 1
        this._dec(this.activeByTask, taskId)
        this._pump()
        this._notifyIdle(taskId)
      })
    }
  }

  /** 服务退出:清空所有尚未开始的下载;进行中的请求由超时兜底 */
  cancelAll() {
    this.queue = []
    this.queuedByTask.clear()
  }

  /** 取消某任务尚未开始的下载(进行中的请求由超时兜底) */
  cancelTask(taskId) {
    const id = String(taskId)
    this.queue = this.queue.filter(([, o]) => String((o && o.taskId) || '') !== id)
    this.queuedByTask.delete(id)
  }

  _emit(type, data) {
    const d = Object.assign({}, data || {})
    if (!d.stage) d.stage = type === 'image:downloaded' || type === 'image:duplicate' ? 'download' : 'filter'
    if (type === 'image:downloaded') { d.ok = true; d.status = 'ok' }
    else if (type === 'image:duplicate') { d.ok = false; d.status = 'duplicate' }
    else if (type === 'image:filtered') { d.ok = false; d.status = 'filtered' }
    else if (type === 'image:download-failed') { d.ok = false; d.status = 'failed' }
    if (!d.message) {
      if (type === 'image:downloaded') d.message = '图片下载完成:' + (d.assetId || '')
      else if (type === 'image:duplicate') d.message = '重复图片,未保存:' + (d.assetId || '')
      else if (type === 'image:filtered') d.message = '图片质量过滤:' + (d.reason || '')
    }
    if (this.tasks) { try { this.tasks.noteImageEvent(type, d) } catch { /* ignore */ } }
    if (this.events) this.events.publish(type, d)
  }

  stats(taskId) {
    if (taskId) {
      return {
        active: this.activeByTask.get(String(taskId)) || 0,
        queued: this.queuedByTask.get(String(taskId)) || 0,
        concurrency: this.concurrency,
      }
    }
    return { active: this.active, queued: this.queue.length, concurrency: this.concurrency }
  }

  _dirFor(taskId) {
    const root = this.rootProvider()
    const sub = path.join(root, safeSlug(taskId || 'library', 'library'))
    fs.mkdirSync(sub, { recursive: true })
    return sub
  }

  /** 下载指定 id 列表;返回汇总 */
  async downloadIds(ids, opts) {
    const o = opts || {}
    const list = (ids || []).slice(0, 500)
    const results = { ok: 0, failed: 0, duplicate: 0, skipped: 0, filtered: 0, items: [] }
    let cursor = 0
    const workers = Array.from({ length: Math.min(this.concurrency, Math.max(1, list.length)) }, async () => {
      while (true) {
        const i = cursor++
        if (i >= list.length) return
        const id = list[i]
        try {
          const r = await this.downloadOne(id, o)
          if (r.status === 'done') results.ok += 1
          else if (r.status === 'duplicate') results.duplicate += 1
          else if (r.status === 'filtered') results.filtered = (results.filtered || 0) + 1
          else results.skipped += 1
          results.items.push({ id, status: r.status, localPath: r.localPath || null })
        } catch (err) {
          results.failed += 1
          results.items.push({ id, status: 'failed', error: String(err.message || err) })
        }
      }
    })
    await Promise.all(workers)
    if (o.taskId) this._notifyIdle(String(o.taskId))
    return results
  }

  /** 按任务下载未下载的资源 */
  async downloadTask(taskId, opts) {
    const o = opts || {}
    const { items } = this.assets.list({ taskId, downloaded: false, limit: o.limit || 100, offset: 0 })
    return this.downloadIds(items.map((a) => a.id), Object.assign({ taskId }, o))
  }

  async downloadOne(id, opts) {
    const o = opts || {}
    const asset = this.assets.get(id)
    if (!asset) throw new Error('资源不存在')
    if (asset.downloadStatus === 'done' && asset.localPath && fs.existsSync(asset.localPath)) {
      return { status: 'skipped', localPath: asset.localPath }
    }

    const dir = this._dirFor(o.taskId || asset.taskId)
    let got
    try {
      got = await withTimeout(downloadAsset(this.fetcher, asset, { dir, maxBytes: this.maxBytes }), o.timeoutMs || 45000, '下载 ' + asset.imageUrl)
    } catch (err) {
      const msg = String((err && err.message) || err).slice(0, 300)
      try { this.assets.setDownloadFailed(asset.id, msg) } catch { /* ignore */ }
      this._emit('image:download-failed', {
        taskId: asset.taskId, assetId: asset.id, url: asset.imageUrl, error: msg,
        message: '图片下载失败:' + msg,
      })
      throw err
    }

    const info = got.info
    const verdict = qualityVerdict(info, o.filters)
    if (verdict) {
      // 质量不合格的图片不留在磁盘上,避免"库里没有但文件还在"
      try { if (got.localPath && fs.existsSync(got.localPath)) fs.unlinkSync(got.localPath) } catch { /* ignore */ }
      this.assets.setInspected(asset.id, info)
      this.assets.setFiltered(asset.id, verdict)
      this._emit('image:filtered', { taskId: asset.taskId, assetId: asset.id, reason: verdict })
      return { status: 'filtered', localPath: null }
    }
    // 同一张图的不同尺寸/不同 URL:用 pHash 做近重复检查,避免把 3 个分辨率当成 3 张图
    if (info.phash) {
      const near = this.assets.findNearPhash(info.phash, 8)
        .filter((x) => x.asset.id !== asset.id && x.asset.taskId === asset.taskId && x.asset.downloadStatus === 'done')
      if (near.length) {
        try { fs.unlinkSync(got.localPath) } catch { /* 文件可能已被清理 */ }
        this.assets.setInspected(asset.id, info)
        this.assets.setDownloadFailed(asset.id, '重复图片(pHash 与已保存资源相似:' + near[0].asset.id + ')')
        this.dbMarkDuplicate(asset.id)
        this._emit('image:duplicate', { taskId: asset.taskId, assetId: asset.id, of: near[0].asset.id, distance: near[0].distance })
        return { status: 'duplicate', localPath: null }
      }
    }
    const existing = this.assets.findBySha(got.sha256)
    if (existing && existing.id !== asset.id) {
      this.assets.setInspected(asset.id, { width: info.width, height: info.height, format: info.format, mimeType: info.mimeType, fileSize: info.fileSize, sha256: info.sha256, phash: info.phash })
      this.assets.setDownloadFailed(asset.id, '重复图片(与已保存资源同 SHA-256)')
      this.dbMarkDuplicate(asset.id)
      this._emit('image:duplicate', { taskId: asset.taskId, assetId: asset.id, of: existing.id })
      return { status: 'duplicate', localPath: null }
    }

    this.assets.setInspected(asset.id, { width: info.width, height: info.height, format: info.format, mimeType: info.mimeType, fileSize: info.fileSize, sha256: info.sha256, phash: info.phash })
    this.assets.setDownloaded(asset.id, { localPath: got.localPath, sha256: got.sha256, fileSize: info.fileSize })
    this._emit('image:downloaded', { taskId: asset.taskId, assetId: asset.id, localPath: got.localPath, bytes: info.fileSize, width: info.width, height: info.height })
    return { status: 'done', localPath: got.localPath }
  }

  dbMarkDuplicate(id) {
    try { this.assets.db.prepare("UPDATE assets SET download_status = 'duplicate' WHERE id = ?").run(String(id)) } catch { /* ignore */ }
  }

  /** 只做分析(不落盘):用于 Phase 3 的资源入库时补齐元数据 */
  async inspectOnly(id) {
    const asset = this.assets.get(id)
    if (!asset) throw new Error('资源不存在')
    const res = await this.fetcher.fetch(asset.imageUrl, { maxBytes: this.maxBytes, timeoutMs: 30000, retries: 1, referer: asset.sourcePage || undefined })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const info = await inspectBuffer(res.body, { mimeHint: res.contentType })
    this.assets.setInspected(asset.id, info)
    return info
  }
}

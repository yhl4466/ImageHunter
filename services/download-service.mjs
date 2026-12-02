import path from 'node:path'
import fs from 'node:fs'
import { downloadAsset } from '../core/downloader.mjs'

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
    this.rootProvider = o.root || (() => path.join(process.cwd(), 'downloads', 'crawl'))
    this.concurrency = o.concurrency || 3
    this.maxBytes = o.maxBytes || 30 * 1024 * 1024
    this.queue = []
    this.active = 0
  }

  /** 后台排队下载(自动下载用),最多 concurrency 个并发 */
  queueDownload(id, opts) {
    this.queue.push([id, opts || {}])
    this._pump()
  }

  _pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const [id, o] = this.queue.shift()
      this.active += 1
      this.downloadOne(id, o).catch(() => {}).finally(() => { this.active -= 1; this._pump() })
    }
  }

  _emit(type, data) {
    if (this.events) this.events.publish(type, data)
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
    const got = await downloadAsset(this.fetcher, asset, { dir, maxBytes: this.maxBytes })

    const info = got.info
    const verdict = qualityVerdict(info, o.filters)
    if (verdict) {
      this.assets.setInspected(asset.id, info)
      this.assets.setFiltered(asset.id, verdict)
      this._emit('image:filtered', { taskId: asset.taskId, assetId: asset.id, reason: verdict })
      return { status: 'filtered', localPath: null }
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

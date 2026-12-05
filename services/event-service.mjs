import { stageLabel } from './task-stages.mjs'

/**
 * SSE 事件中心(3.4)
 *
 * - 所有事件先写入 ActivityStore 再广播,页面刷新/断线/重启都能恢复;
 * - eventId 使用数据库自增 id,跨进程重启依然单调递增,可直接作为 Last-Event-ID;
 * - 没有持久化存储时(单元测试)退化为内存环形缓冲。
 */

function defaultMessage(type, p) {
  const label = p.stage ? stageLabel(p.stage) : ''
  const obj = p.objectId || p.url || p.candidateId || p.assetId || ''
  switch (type) {
    case 'task:created': return '任务已创建'
    case 'task:stage': return (label ? '进入阶段:' + label : '阶段更新')
    case 'task:running': return '任务开始执行'
    case 'task:paused': return '任务已暂停'
    case 'task:resumed': return '任务已恢复'
    case 'task:completed': return '任务完成'
    case 'task:failed': return '任务失败'
    case 'task:cancelled': return '任务已取消'
    case 'task:interrupted': return '服务重启,任务被中断'
    case 'ai:started': return 'AI 搜索代理已启动'
    case 'ai:request': return '已向模型发出请求'
    case 'ai:response': return '模型已返回'
    case 'ai:action': return '模型输出的 Action'
    case 'ai:search': return '搜索完成:' + (p.query || '')
    case 'ai:inspect': return '网页检查:' + (p.url || '')
    case 'ai:decision': return 'AI 决策:' + (p.decision || '')
    case 'ai:finish': return 'AI 结束搜索'
    case 'ai:error': return 'AI 调用失败'
    case 'search:start': return '开始搜索 [' + (p.engine || '') + '] ' + (p.query || '')
    case 'search:end': return '搜索返回 [' + (p.engine || '') + '] ' + (p.results == null ? '' : p.results + ' 条')
    case 'search:error': return '搜索失败 [' + (p.engine || '') + '] ' + (p.error || '')
    case 'source:candidate': return '候选' + (p.status === 'accept' ? '通过' : (p.status === 'reject' ? '拒绝' : '待验证')) + ':' + (p.title || p.url || '')
    case 'crawl:page-fetched': return '抓取成功:' + (p.url || '')
    case 'crawl:page-failed': return '抓取失败:' + (p.url || '') + ' ' + (p.error || '')
    case 'image:discovered': return '发现图片'
    case 'image:filtered': return '图片被过滤:' + (p.reason || '')
    case 'image:downloaded': return '图片下载完成'
    default: return obj ? type + ': ' + obj : type
  }
}

export class EventService {
  constructor(opts) {
    const o = opts || {}
    this.clients = new Set()
    this.seq = 0
    this.buffer = new Map()
    this.bufferLimit = o.bufferLimit || 200
    this.maxClients = o.maxClients || 50
    this.heartbeatMs = o.heartbeatMs || 15000
    this.store = o.store || null
  }

  _push(taskId, payload) {
    const key = taskId || '_global'
    let list = this.buffer.get(key)
    if (!list) { list = []; this.buffer.set(key, list) }
    list.push(payload)
    if (list.length > this.bufferLimit) list.splice(0, list.length - this.bufferLimit)
  }

  /**
   * 发布事件。opts.persist=false 表示只广播不落库(高频心跳类事件)。
   */
  publish(type, data, opts) {
    const o = opts || {}
    const d = data || {}
    const payload = Object.assign({}, d)
    payload.type = type
    payload.at = payload.at || new Date().toISOString()
    payload.stage = payload.stage || (d && d.currentStage) || null
    payload.stageLabel = payload.stage ? stageLabel(payload.stage) : null
    if (this.store && o.persist !== false) {
      try {
        const row = this.store.add({
          taskId: payload.taskId || null,
          runId: payload.runId || payload.aiRunId || null,
          stage: payload.stage,
          type,
          status: payload.status || null,
          message: payload.message || defaultMessage(type, payload),
          objectId: payload.objectId || payload.assetId || payload.candidateId || payload.url || null,
          durationMs: payload.durationMs != null ? payload.durationMs : (payload.ms != null ? payload.ms : null),
          ok: typeof payload.ok === 'boolean' ? payload.ok : null,
          error: payload.error || null,
          data: d,
          at: payload.at,
        })
        payload.eventId = row.id
        payload.seq = row.id
        payload.persisted = true
      } catch (err) {
        payload.eventId = ++this.seq
        payload.seq = payload.eventId
        payload._persistError = String((err && err.message) || err)
      }
    } else {
      payload.eventId = ++this.seq
      payload.seq = payload.eventId
    }
    const taskKey = payload.taskId || null
    this._push(taskKey, payload)
    if (taskKey !== '_global') this._push('_global', payload)
    this._send(null, payload)
    return payload
  }

  _frame(payload) {
    return 'id: ' + payload.eventId + '\nevent: ' + payload.type + '\ndata: ' + JSON.stringify(payload) + '\n\n'
  }

  _send(client, payload) {
    const frame = this._frame(payload)
    for (const c of this.clients) {
      if (client && c !== client) continue
      if (c.taskId && payload.taskId && c.taskId !== payload.taskId) continue
      if (c.taskId && !payload.taskId) continue
      try { c.res.write(frame) } catch { this._drop(c) }
    }
  }

  _drop(client) {
    if (!client) return
    this.clients.delete(client)
    try { client.res.end() } catch { /* ignore */ }
    if (client.timer) clearInterval(client.timer)
  }

  /** 挂载一个 SSE 连接;opts: {taskId, after} */
  subscribe(req, res, opts) {
    const o = opts || {}
    if (this.clients.size >= this.maxClients) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('too many sse clients')
      return null
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 3000\n\n')
    const client = { res, taskId: o.taskId || null, timer: null }
    this.clients.add(client)

    const lastId = Number(req.headers['last-event-id'] || o.after || 0)
    if (lastId > 0) this.backfill(client, lastId, o.taskId)

    client.timer = setInterval(() => {
      try { res.write(': ping ' + Date.now() + '\n\n') } catch { this._drop(client) }
    }, this.heartbeatMs)
    if (client.timer.unref) client.timer.unref()

    const close = () => this._drop(client)
    req.on('close', close)
    req.on('error', close)
    return client
  }

  /** 断线重连补发:优先从数据库按 id 顺序补,保证跨重启可恢复 */
  backfill(client, lastId, taskId) {
    if (this.store) {
      let after = Number(lastId) || 0
      for (let page = 0; page < 6; page++) {
        let out
        try { out = this.store.list({ taskId: taskId || undefined, after, limit: 300, order: 'asc' }) } catch { return }
        for (const row of out.items) {
          const payload = Object.assign({}, row.data || {}, {
            taskId: row.taskId, runId: row.runId, stage: row.stage, stageLabel: stageLabel(row.stage),
            type: row.type, status: row.status, message: row.message, objectId: row.objectId,
            durationMs: row.durationMs, ok: row.ok, error: row.error, at: row.at,
            eventId: row.eventId, seq: row.eventId, persisted: true,
          })
          try { client.res.write(this._frame(payload)) } catch { return }
        }
        if (!out.hasMore) break
        after = out.nextCursor
      }
      return
    }
    const keys = taskId ? [taskId] : [...this.buffer.keys()]
    const all = []
    for (const k of keys) for (const p of this.buffer.get(k) || []) if (p.eventId > lastId) all.push(p)
    all.sort((a, b) => a.eventId - b.eventId)
    for (const p of all.slice(-100)) {
      try { client.res.write(this._frame(p)) } catch { break }
    }
  }

  clientCount() { return this.clients.size }

  closeAll() {
    for (const c of [...this.clients]) this._drop(c)
  }
}

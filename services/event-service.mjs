/**
 * SSE 事件中心:所有任务事件在这里汇总,再分发给订阅的浏览器。
 * 支持按 taskId 过滤、断线重连的 Last-Event-ID 补发(内存环形缓冲)。
 */

export class EventService {
  constructor(opts) {
    const o = opts || {}
    this.clients = new Set()
    this.seq = 0
    this.buffer = new Map() // taskId -> [{id, event}]
    this.bufferLimit = o.bufferLimit || 200
    this.maxClients = o.maxClients || 50
    this.heartbeatMs = o.heartbeatMs || 15000
  }

  _push(taskId, payload) {
    const key = taskId || '_global'
    let list = this.buffer.get(key)
    if (!list) { list = []; this.buffer.set(key, list) }
    list.push(payload)
    if (list.length > this.bufferLimit) list.splice(0, list.length - this.bufferLimit)
  }

  publish(type, data) {
    const payload = Object.assign({}, data || {})
    payload.type = type
    payload.eventId = ++this.seq
    payload.at = payload.at || new Date().toISOString()
    this._push(payload.taskId || null, payload)
    if (!payload.taskId) this._push('_global', payload)
    this._send(null, payload)
    return payload
  }

  _send(client, payload) {
    const frame = 'id: ' + payload.eventId + '\nevent: ' + payload.type + '\ndata: ' + JSON.stringify(payload) + '\n\n'
    for (const c of this.clients) {
      if (client && c !== client) continue
      if (c.taskId && payload.taskId && c.taskId !== payload.taskId) continue
      try { c.res.write(frame) } catch { this._drop(c) }
    }
  }

  _drop(client) {
    if (!client) return
    this.clients.delete(client)
    try { client.res.end() } catch { /* ignore */ }
    if (client.timer) clearInterval(client.timer)
  }

  /** 挂载一个 SSE 连接 */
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

    const lastId = Number(req.headers['last-event-id'] || 0)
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

  backfill(client, lastId, taskId) {
    const keys = taskId ? [taskId] : [...this.buffer.keys()]
    const all = []
    for (const k of keys) for (const p of this.buffer.get(k) || []) if (p.eventId > lastId) all.push(p)
    all.sort((a, b) => a.eventId - b.eventId)
    for (const p of all.slice(-100)) {
      try { client.res.write('id: ' + p.eventId + '\nevent: ' + p.type + '\ndata: ' + JSON.stringify(p) + '\n\n') } catch { break }
    }
  }

  clientCount() { return this.clients.size }

  closeAll() {
    for (const c of [...this.clients]) this._drop(c)
  }
}

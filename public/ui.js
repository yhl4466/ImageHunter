/* ImageHunter 2.0 任务中心前端(无构建、原生 JS) */
(function () {
  'use strict'

  var $ = function (sel, root) { return (root || document).querySelector(sel) }
  var state = {
    page: 'dashboard', taskId: '', tasks: [], assets: [], selected: new Set(),
    es: null, stats: null, logs: [], queue: [], health: null, filter: { q: '', format: '', sort: 'newest' },
  }

  /* ---------- 基础工具 ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function fmtTime(iso) {
    if (!iso) return '—'
    var d = new Date(iso)
    if (isNaN(d.getTime())) return '—'
    var p = function (n) { return (n < 10 ? '0' : '') + n }
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
  }
  function fmtBytes(n) {
    n = Number(n) || 0
    if (n < 1024) return n + ' B'
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'
    return (n / 1073741824).toFixed(2) + ' GB'
  }
  function fmtNum(n) { return (Number(n) || 0).toLocaleString('zh-CN') }
  function dur(ms) {
    ms = Number(ms) || 0
    if (!ms) return '—'
    var s = Math.round(ms / 1000)
    if (s < 60) return s + ' 秒'
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'
    return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分'
  }
  function statusPill(st) {
    var map = {
      CREATED: ['idle', '已创建'], QUEUED: ['run', '排队中'], RUNNING: ['run', '运行中'],
      PAUSED: ['warn', '已暂停'], RESUMING: ['warn', '恢复中'], COMPLETED: ['ok', '已完成'],
      FAILED: ['bad', '失败'], CANCELLED: ['idle', '已取消'],
    }
    var m = map[st] || ['idle', st || '未知']
    return '<span class="pill ' + m[0] + '">' + esc(m[1]) + '</span>'
  }
  function toast(msg, kind) {
    var box = document.createElement('div')
    box.className = 'toast ' + (kind || '')
    box.textContent = msg
    $('#toasts').appendChild(box)
    setTimeout(function () { box.remove() }, 4200)
  }

  async function api(path, opts) {
    var res = await fetch(path, opts)
    var body = null
    try { body = await res.json() } catch (e) { body = null }
    if (!res.ok || !body || body.ok === false) {
      var msg = body && body.error ? body.error.message : ('HTTP ' + res.status)
      throw new Error(msg)
    }
    return body.data
  }
  function post(path, payload) {
    return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })
  }

  /* ---------- 路由 ---------- */
  function parseHash() {
    var h = location.hash.replace(/^#\/?/, '')
    var parts = h.split('/')
    return { page: parts[0] || 'dashboard', id: parts[1] || '' }
  }

  function setCrumbs(text) { $('#crumbs').textContent = text }

  function markNav(page) {
    var links = document.querySelectorAll('#nav a')
    for (var i = 0; i < links.length; i++) links[i].classList.toggle('active', links[i].getAttribute('data-page') === page)
  }

  var views = {}

  function render() {
    var r = parseHash()
    var isDetail = r.page === 'tasks' && !!r.id
    state.page = isDetail ? 'taskDetail' : r.page
    markNav(isDetail ? 'tasks' : r.page)
    var view = $('#view')
    view.innerHTML = '<div class="empty">加载中…</div>'
    var fn = isDetail ? views.taskDetail : (views[r.page] || views.dashboard)
    Promise.resolve().then(function () { return fn(r.id) }).catch(function (err) {
      view.innerHTML = '<div class="panel"><h3>出错了</h3><div class="mono">' + esc(err.message) + '</div></div>'
    })
  }

  /* ---------- 总览 ---------- */
  views.dashboard = async function () {
    setCrumbs('总览')
    var stats = await api('/api/system/stats')
    var tasks = await api('/api/tasks?limit=8')
    state.stats = stats
    var a = stats.assets || {}
    var urlTotal = 0
    Object.keys(stats.urls || {}).forEach(function (k) { urlTotal += stats.urls[k] })
    var html = '<div class="cards">' +
      stat('运行中任务', fmtNum(stats.runningTasks), 'SSE 客户端 ' + stats.sseClients) +
      stat('图片资源', fmtNum(a.total), '已下载 ' + fmtNum(a.downloaded)) +
      stat('URL 队列', fmtNum(urlTotal), '已完成 ' + fmtNum(stats.urls.done || 0)) +
      stat('累计体积', fmtBytes(a.bytes), '已哈希 ' + fmtNum(a.hashed)) +
      '</div>'
    html += '<div class="panel"><h3>最近任务 <a href="#/tasks" class="mono">全部 →</a></h3>' + tasksTable(tasks.items) + '</div>'
    html += '<div class="panel"><h3>来源站点</h3>' + sourcesTable(stats.sources || []) + '</div>'
    $('#view').innerHTML = html
    bindTaskActions()
  }

  function stat(k, v, s) {
    return '<div class="card-stat"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div><div class="s">' + esc(s || '') + '</div></div>'
  }

  function tasksTable(items) {
    if (!items || !items.length) return '<div class="empty">还没有任务,去「新建任务」开始第一次采集。</div>'
    var rows = items.map(function (t) {
      var live = (t.stats && t.stats.pagesFetched) || 0
      return '<tr data-task="' + esc(t.id) + '">' +
        '<td><a href="#/tasks/' + esc(t.id) + '">' + esc(t.name) + '</a><div class="mono">' + esc(t.id) + '</div></td>' +
        '<td>' + esc(t.mode) + '</td>' +
        '<td>' + statusPill(t.status) + '</td>' +
        '<td>' + fmtNum(live) + ' 页</td>' +
        '<td class="mono">' + fmtTime(t.createdAt) + '</td>' +
        '<td>' + taskActions(t) + '</td>' +
        '</tr>'
    }).join('')
    return '<table><thead><tr><th>任务</th><th>模式</th><th>状态</th><th>已抓页面</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table>'
  }

  function taskActions(t) {
    var id = esc(t.id)
    var out = '<div class="row">'
    if (t.status === 'RUNNING') {
      out += btn('暂停', 'data-act="pause" data-id="' + id + '"')
      out += btn('取消', 'data-act="cancel" data-id="' + id + '" class="danger"')
    } else if (t.status === 'PAUSED') {
      out += btn('继续', 'data-act="resume" data-id="' + id + '" class="primary"')
    } else if (t.status === 'CREATED' || t.status === 'FAILED' || t.status === 'CANCELLED') {
      out += btn('启动', 'data-act="start" data-id="' + id + '" class="primary"')
    } else if (t.status === 'COMPLETED') {
      out += btn('重试失败项', 'data-act="retry" data-id="' + id + '"')
    }
    out += btn('删除', 'data-act="delete" data-id="' + id + '" class="ghost"')
    return out + '</div>'
  }
  function btn(label, attrs) { return '<button ' + attrs + '>' + esc(label) + '</button>' }

  function bindTaskActions() {
    document.querySelectorAll('[data-act]').forEach(function (el) {
      el.onclick = async function (ev) {
        ev.stopPropagation()
        var act = el.getAttribute('data-act')
        var id = el.getAttribute('data-id')
        el.disabled = true
        try {
          if (act === 'delete') {
            if (!confirm('删除任务会同时删除其 URL 队列、图片记录与日志,确认?')) { el.disabled = false; return }
            await api('/api/tasks/' + id, { method: 'DELETE' })
            toast('任务已删除', 'ok')
          } else {
            await post('/api/tasks/' + id + '/' + act)
            toast('已执行:' + act, 'ok')
          }
          render()
        } catch (err) {
          toast('操作失败:' + err.message, 'bad')
          el.disabled = false
        }
      }
    })
  }

  function sourcesTable(list) {
    if (!list.length) return '<div class="empty">暂无来源记录</div>'
    var rows = list.map(function (s) {
      return '<tr><td class="mono">' + esc(s.domain) + '</td><td>' + fmtNum(s.totalPages) + '</td><td>' + fmtNum(s.totalAssets) + '</td><td class="mono">' + fmtTime(s.lastCrawledAt) + '</td></tr>'
    }).join('')
    return '<table><thead><tr><th>域名</th><th>页面</th><th>图片</th><th>最近抓取</th></tr></thead><tbody>' + rows + '</tbody></table>'
  }

  /* ---------- 新建任务 ---------- */
  var MODES = [
    { id: 'site', name: '单网站递归', desc: '从一个 URL 出发,递归发现页面与图片' },
    { id: 'multi', name: '多网站探索', desc: '多个种子 URL 并行,各自独立队列' },
    { id: 'monitor', name: '持续监控', desc: '保留配置,后续可定时增量采集' },
    { id: 'search', name: '多源搜索', desc: '跳转到旧版多引擎图片搜索' },
  ]

  views.new = async function () {
    setCrumbs('新建任务')
    var cfg = await api('/api/system/config')
    var d = cfg.crawler || {}
    var html = '<div class="panel"><h3>工作模式</h3><div class="modes" id="modes">' +
      MODES.map(function (m) {
        return '<div class="mode' + (m.id === 'site' ? ' sel' : '') + '" data-mode="' + m.id + '"><b>' + esc(m.name) + '</b><small>' + esc(m.desc) + '</small></div>'
      }).join('') + '</div></div>'

    html += '<div class="panel"><h3>任务配置</h3><div class="form-grid">' +
      '<div class="field wide"><label>任务名称</label><input id="f-name" placeholder="例如:某站插画合集"></div>' +
      '<div class="field wide"><label>种子 URL(每行一个,最多 50)</label><textarea id="f-seeds" placeholder="https://example.com/gallery/"></textarea><small>只允许公开 http/https;默认同域递归,不跨站。</small></div>' +
      '<div class="field"><label>允许的域名(留空=种子域名)</label><input id="f-domains" placeholder="example.com, cdn.example.com"></div>' +
      '<div class="field"><label>最大深度</label><input id="f-depth" type="number" min="0" max="10" value="' + d.maxDepth + '"></div>' +
      '<div class="field"><label>最大页面数</label><input id="f-pages" type="number" min="1" max="5000" value="' + d.maxPages + '"></div>' +
      '<div class="field"><label>最大图片数</label><input id="f-images" type="number" min="1" max="100000" value="' + d.maxImages + '"></div>' +
      '<div class="field"><label>全局并发</label><input id="f-conc" type="number" min="1" max="16" value="' + d.concurrency + '"></div>' +
      '<div class="field"><label>单域名并发</label><input id="f-domconc" type="number" min="1" max="8" value="' + d.perDomainConcurrency + '"></div>' +
      '<div class="field"><label>请求间隔(毫秒)</label><input id="f-interval" type="number" min="0" max="30000" value="' + d.minIntervalMs + '"></div>' +
      '<div class="field"><label>最大重试</label><input id="f-retries" type="number" min="0" max="5" value="' + d.maxRetries + '"></div>' +
      '<div class="field"><label>页面超时(毫秒)</label><input id="f-timeout" type="number" min="1000" max="60000" value="' + d.pageTimeoutMs + '"></div>' +
      '<div class="field"><label>遵守 robots.txt</label><select id="f-robots"><option value="1">是(推荐)</option><option value="0">否</option></select></div>' +
      '<div class="field"><label>自动下载图片</label><select id="f-auto"><option value="0">否,先入库</option><option value="1">是,发现即下载</option></select></div>' +
      '<div class="field"><label>JS 渲染兜底</label><select id="f-browser"><option value="0">否(默认,只走 HTTP)</option><option value="1">是,内容稀薄时用无头浏览器渲染</option></select></div>' +
      '<div class="field"><label>网络通道</label><select id="f-proxy"><option value="0">直连(默认)</option><option value="1">走旧版设置里的代理</option></select></div>' +
      '</div><div class="row" style="margin-top:16px"><button class="primary" id="f-submit">创建并启动</button><span class="mono" id="f-hint"></span></div></div>'

    $('#view').innerHTML = html
    var mode = 'site'
    document.querySelectorAll('#modes .mode').forEach(function (el) {
      el.onclick = function () {
        document.querySelectorAll('#modes .mode').forEach(function (x) { x.classList.remove('sel') })
        el.classList.add('sel')
        mode = el.getAttribute('data-mode')
        if (mode === 'search') $('#f-hint').innerHTML = '多源搜索请使用 <a href="/search.html">旧版搜索页</a>'
        else $('#f-hint').textContent = ''
      }
    })
    $('#f-submit').onclick = async function () {
      if (mode === 'search') { location.href = '/search.html'; return }
      var seeds = $('#f-seeds').value.split('\n').map(function (s) { return s.trim() }).filter(Boolean)
      if (!seeds.length) { toast('请填写至少一个种子 URL', 'bad'); return }
      var domains = $('#f-domains').value.split(/[,,\s]+/).map(function (s) { return s.trim() }).filter(Boolean)
      var config = {
        seedUrls: seeds, allowedDomains: domains,
        maxDepth: +$('#f-depth').value, maxPages: +$('#f-pages').value, maxImages: +$('#f-images').value,
        concurrency: +$('#f-conc').value, perDomainConcurrency: +$('#f-domconc').value,
        minIntervalMs: +$('#f-interval').value, maxRetries: +$('#f-retries').value,
        pageTimeoutMs: +$('#f-timeout').value,
        respectRobots: $('#f-robots').value === '1',
        autoDownload: $('#f-auto').value === '1',
        useBrowserFallback: $('#f-browser').value === '1',
        useProxy: $('#f-proxy').value === '1',
      }
      $('#f-submit').disabled = true
      try {
        var task = await post('/api/tasks', { name: $('#f-name').value.trim() || '未命名任务', mode: mode, config: config, autoStart: false })
        await post('/api/tasks/' + task.id + '/start')
        toast('任务已创建并启动', 'ok')
        location.hash = '#/tasks/' + task.id
      } catch (err) {
        toast('创建失败:' + err.message, 'bad')
        $('#f-submit').disabled = false
      }
    }
  }

  /* ---------- 任务列表 ---------- */
  views.tasks = async function () {
    setCrumbs('任务管理')
    var data = await api('/api/tasks?limit=100')
    $('#view').innerHTML = '<div class="panel"><h3>全部任务 <small>' + data.items.length + ' 个</small></h3>' + tasksTable(data.items) + '</div>'
    bindTaskActions()
  }

  /* ---------- 任务详情 ---------- */
  views.tasksDetail = null
  views.taskDetail = async function (id) {
    if (!id) { location.hash = '#/tasks'; return }
    setCrumbs('任务详情')
    var task = await api('/api/tasks/' + id)
    var s = task.stats || {}
    var live = s.live || s.stored || {}
    var queue = s.queue || {}
    var assets = s.assets || {}
    var html = '<div class="panel"><h3><span class="row">' + esc(task.name) + ' ' + statusPill(task.status) +
      '</span><small class="mono">' + esc(task.id) + '</small></h3>'
    html += '<div class="cards">' +
      stat('已抓页面', fmtNum(live.pagesFetched || 0), '待抓 ' + fmtNum(queue.pending || 0)) +
      stat('发现图片', fmtNum(live.imagesDiscovered || 0), '入库 ' + fmtNum(assets.total || 0)) +
      stat('失败', fmtNum(live.pagesFailed || 0), 'robots 拦截 ' + fmtNum(live.pagesSkippedByRobots || 0)) +
      stat('速度', (live.pagesPerSecond || 0) + ' 页/秒', '用时 ' + dur(live.elapsedMs || 0)) +
      '</div>'
    html += '<dl class="kv">' +
      '<dt>模式</dt><dd>' + esc(task.mode) + '</dd>' +
      '<dt>种子</dt><dd class="mono">' + (task.config.seedUrls || []).map(esc).join('<br>') + '</dd>' +
      '<dt>允许域名</dt><dd class="mono">' + (task.config.allowedDomains || []).map(esc).join(', ') + '</dd>' +
      '<dt>限制</dt><dd>深度 ' + task.config.maxDepth + ' · 页面 ' + task.config.maxPages + ' · 图片 ' + task.config.maxImages + ' · 并发 ' + task.config.concurrency + '/' + task.config.perDomainConcurrency + '</dd>' +
      '<dt>停止原因</dt><dd>' + esc(live.stopReason || task.errorMessage || '—') + '</dd>' +
      '</dl>'
    html += '<div class="row" style="margin-top:14px">' + taskActions(task) + '</div></div>'

    html += '<div class="panel"><h3>抓取队列 <small>按优先级排序</small></h3><div id="queue-box"><div class="empty">加载中…</div></div></div>'
    html += '<div class="panel"><h3>日志 <a href="#/logs/' + esc(id) + '" class="mono">查看全部 →</a></h3><div id="log-box"><div class="empty">加载中…</div></div></div>'
    $('#view').innerHTML = html
    bindTaskActions()

    var q = await api('/api/tasks/' + id + '/queue?limit=60')
    $('#queue-box').innerHTML = queueTable(q.items)
    var logs = await api('/api/tasks/' + id + '/logs?limit=20')
    $('#log-box').innerHTML = logList(logs.items)
  }

  function queueTable(items) {
    if (!items.length) return '<div class="empty">队列为空</div>'
    var rows = items.map(function (u) {
      return '<tr><td class="mono">' + esc(u.url) + '</td><td>' + u.depth + '</td><td>' + u.priority + '</td><td>' + statusPillUrl(u.status) + '</td><td class="mono">' + esc(u.error || '') + '</td></tr>'
    }).join('')
    return '<table><thead><tr><th>URL</th><th>深度</th><th>优先级</th><th>状态</th><th>错误</th></tr></thead><tbody>' + rows + '</tbody></table>'
  }
  function statusPillUrl(st) {
    var map = { pending: ['idle', '待抓'], running: ['run', '抓取中'], done: ['ok', '完成'], failed: ['bad', '失败'], skipped: ['warn', '跳过'], filtered: ['warn', '被过滤'] }
    var m = map[st] || ['idle', st]
    return '<span class="pill ' + m[0] + '">' + esc(m[1]) + '</span>'
  }
  function logList(items) {
    if (!items || !items.length) return '<div class="empty">暂无日志</div>'
    return '<div class="logs">' + items.map(function (l) {
      return '<div class="log-row"><span class="mono">' + fmtTime(l.createdAt) + '</span><span class="lv ' + esc(l.level) + '">' + esc(l.level) + '</span><span class="msg">' + esc(l.message || '') + ' <span class="mono">' + esc(l.url || '') + '</span></span></div>'
    }).join('') + '</div>'
  }

  /* ---------- 网页探索 ---------- */
  views.explorer = async function (id) {
    setCrumbs('网页探索')
    var tasks = await api('/api/tasks?limit=50')
    var options = tasks.items.map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + ' (' + esc(t.status) + ')</option>' }).join('')
    $('#view').innerHTML = '<div class="panel"><h3>选择任务 <small>只展示已入库的 URL 关系</small></h3>' +
      '<div class="toolbar"><select id="tree-task">' + (options || '<option value="">暂无任务</option>') + '</select><button id="tree-load">加载</button></div>' +
      '<div class="tree" id="tree-box"><div class="empty">选择一个任务查看页面关系</div></div></div>'
    if (id) $('#tree-task').value = id
    var load = async function () {
      var tid = $('#tree-task').value
      if (!tid) return
      $('#tree-box').innerHTML = '<div class="empty">加载中…</div>'
      try {
        var data = await api('/api/tasks/' + tid + '/tree')
        $('#tree-box').innerHTML = data.roots.length ? renderTree(data.roots) : '<div class="empty">暂无数据</div>'
      } catch (err) { $('#tree-box').innerHTML = '<div class="empty">' + esc(err.message) + '</div>' }
    }
    $('#tree-load').onclick = load
    if (id) load()
  }
  function renderTree(nodes) {
    return '<ul>' + nodes.slice(0, 400).map(function (n) {
      return '<li><div class="node">' + statusPillUrl(n.status) + '<span class="url">' + esc(n.url) + '</span></div>' +
        (n.children && n.children.length ? renderTree(n.children) : '') + '</li>'
    }).join('') + '</ul>'
  }

  /* ---------- 图片库 ---------- */
  views.library = async function (id) {
    setCrumbs('图片库')
    var tasks = await api('/api/tasks?limit=50')
    var opts = '<option value="">全部任务</option>' + tasks.items.map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>' }).join('')
    $('#view').innerHTML = '<div class="panel"><h3>筛选</h3><div class="toolbar">' +
      '<input id="lib-q" placeholder="搜索 URL / 来源页" value="' + esc(state.filter.q) + '">' +
      '<select id="lib-task">' + opts + '</select>' +
      '<select id="lib-format"><option value="">全部格式</option><option>JPEG</option><option>PNG</option><option>WEBP</option><option>GIF</option><option>SVG</option></select>' +
      '<select id="lib-sort"><option value="newest">最新</option><option value="largest">体积最大</option><option value="widest">最宽</option></select>' +
      '<button id="lib-go" class="primary">筛选</button>' +
      '<span class="spacer"></span>' +
      '<button id="lib-dl">下载选中</button><span class="mono" id="lib-sel">已选 0</span>' +
      '</div><div id="lib-grid" class="grid"><div class="empty">加载中…</div></div><div id="lib-more" class="row" style="margin-top:14px"></div></div>'
    if (id) $('#lib-task').value = id
    var offset = 0
    var load = async function (append) {
      var q = $('#lib-q').value.trim()
      var tid = $('#lib-task').value
      var fmt = $('#lib-format').value
      var sort = $('#lib-sort').value
      var url = '/api/assets?limit=60&offset=' + offset + '&sort=' + encodeURIComponent(sort)
      if (q) url += '&q=' + encodeURIComponent(q)
      if (tid) url += '&taskId=' + encodeURIComponent(tid)
      if (fmt) url += '&format=' + encodeURIComponent(fmt)
      var data = await api(url)
      if (!append) state.assets = []
      state.assets = state.assets.concat(data.items)
      $('#lib-grid').innerHTML = state.assets.length ? state.assets.map(assetTile).join('') : '<div class="empty">没有符合条件的结果</div>'
      $('#lib-more').innerHTML = data.items.length >= 60 ? '<button id="lib-next">加载更多</button>' : '<span class="mono">共 ' + data.total + ' 条</span>'
      if ($('#lib-next')) $('#lib-next').onclick = function () { offset += 60; load(true) }
      bindTiles()
    }
    $('#lib-go').onclick = function () { offset = 0; load(false) }
    $('#lib-dl').onclick = async function () {
      var ids = Array.from(state.selected)
      if (!ids.length) { toast('先选择图片', 'bad'); return }
      toast('开始下载 ' + ids.length + ' 张…')
      try {
        var r = await post('/api/assets/batch-download', { ids: ids })
        toast('完成:成功 ' + r.ok + ' · 重复 ' + r.duplicate + ' · 失败 ' + r.failed, r.failed ? 'bad' : 'ok')
        state.selected.clear(); offset = 0; load(false)
      } catch (err) { toast('下载失败:' + err.message, 'bad') }
    }
    function bindTiles() {
      document.querySelectorAll('.tile input[data-id]').forEach(function (cb) {
        cb.onchange = function () {
          if (cb.checked) state.selected.add(cb.getAttribute('data-id'))
          else state.selected.delete(cb.getAttribute('data-id'))
          cb.closest('.tile').classList.toggle('sel', cb.checked)
          $('#lib-sel').textContent = '已选 ' + state.selected.size
        }
      })
    }
    load(false)
  }

  function assetTile(a) {
    var meta = []
    if (a.width && a.height) meta.push(a.width + '×' + a.height)
    if (a.format) meta.push(a.format)
    if (a.fileSize) meta.push(fmtBytes(a.fileSize))
    var thumb = a.downloadStatus === 'done'
      ? '<img loading="lazy" src="/api/assets/' + esc(a.id) + '/file" alt="">'
      : '<img loading="lazy" src="/api/assets/' + esc(a.id) + '/thumb" alt="" onerror="this.parentNode.innerHTML=\'<div class=&quot;miss&quot;>缩略图加载失败</div>\'">'
    if (a.downloadStatus === 'duplicate') thumb = '<div class="miss">重复图片(SHA-256)</div>'
    return '<div class="tile' + (state.selected.has(a.id) ? ' sel' : '') + '">' +
      '<div class="thumb">' + thumb + '</div>' +
      '<div class="meta"><label class="row"><input type="checkbox" data-id="' + esc(a.id) + '"' + (state.selected.has(a.id) ? ' checked' : '') + '> <b>' + esc((a.imageUrl || '').split('/').pop().slice(0, 32)) + '</b></label>' +
      '<span>' + esc(meta.join(' · ')) + '</span>' +
      '<span class="mono">' + esc(a.sourceDomain || '') + '</span></div></div>'
  }

  /* ---------- 日志 ---------- */
  views.logs = async function (id) {
    setCrumbs('日志')
    var tasks = await api('/api/tasks?limit=50')
    var opts = '<option value="">全部任务</option>' + tasks.items.map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>' }).join('')
    $('#view').innerHTML = '<div class="panel"><h3>采集日志</h3><div class="toolbar">' +
      '<select id="log-task">' + opts + '</select>' +
      '<select id="log-level"><option value="">全部级别</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option></select>' +
      '<input id="log-q" placeholder="搜索消息 / URL">' +
      '<button id="log-go" class="primary">查询</button></div>' +
      '<div id="log-box"><div class="empty">加载中…</div></div></div>'
    if (id) $('#log-task').value = id
    var load = async function () {
      var url = '/api/tasks/' + ($('#log-task').value || '') + '/logs?limit=300'
      if (!$('#log-task').value) {
        $('#log-box').innerHTML = '<div class="empty">请先选择一个任务</div>'
        return
      }
      if ($('#log-level').value) url += '&level=' + encodeURIComponent($('#log-level').value)
      if ($('#log-q').value.trim()) url += '&q=' + encodeURIComponent($('#log-q').value.trim())
      var data = await api(url)
      $('#log-box').innerHTML = logList(data.items)
    }
    $('#log-go').onclick = load
    if (id) load()
  }

  /* ---------- 设置 ---------- */
  views.settings = async function () {
    setCrumbs('设置')
    var cfg = await api('/api/system/config')
    var s = cfg.settings || {}
    var c = cfg.crawler || {}
    var html = '<div class="panel"><h3>采集默认值 <small>新建任务时预填</small></h3><dl class="kv">' +
      '<dt>最大深度</dt><dd>' + c.maxDepth + '</dd><dt>最大页面</dt><dd>' + c.maxPages + '</dd>' +
      '<dt>全局并发</dt><dd>' + c.concurrency + '</dd><dt>单域并发</dt><dd>' + c.perDomainConcurrency + '</dd>' +
      '<dt>请求间隔</dt><dd>' + c.minIntervalMs + ' ms</dd><dt>页面超时</dt><dd>' + c.pageTimeoutMs + ' ms</dd>' +
      '<dt>遵守 robots</dt><dd>' + (c.respectRobots ? '是' : '否') + '</dd>' +
      '<dt>数据库</dt><dd class="mono">' + esc(c.dbFile || '') + '</dd>' +
      '<dt>下载目录</dt><dd class="mono">' + esc(c.downloadDir || '') + '</dd>' +
      '</dl></div>'
    html += '<div class="panel"><h3>搜索与代理 <small>沿用旧版设置,保存后立即生效</small></h3><dl class="kv">' +
      '<dt>安全模式</dt><dd>' + (s.safeMode ? '开' : '关') + '</dd>' +
      '<dt>允许受限来源</dt><dd>' + (s.allowRestricted ? '是' : '否') + '</dd>' +
      '<dt>代理</dt><dd class="mono">' + esc(s.useProxy ? s.proxy : '未启用') + '</dd>' +
      '<dt>启用的图源</dt><dd class="mono">' + esc((s.engines || []).join(', ')) + '</dd>' +
      '</dl><div class="row" style="margin-top:12px"><a href="/search.html?settings=1">打开旧版设置面板 →</a></div></div>'
    html += '<div class="panel"><h3>健康状态</h3><div id="health-box" class="mono">加载中…</div></div>'
    $('#view').innerHTML = html
    var h = await api('/api/system/health')
    $('#health-box').textContent = JSON.stringify(h, null, 2)
  }

  views.taskDetailPage = function (id) { return views.taskDetail(id) }

  /* ---------- SSE ---------- */
  function connectEvents() {
    if (state.es) state.es.close()
    var es = new EventSource('/api/events')
    state.es = es
    es.onopen = function () { setLive(true) }
    es.onerror = function () { setLive(false) }
    es.onmessage = function () { /* 具名事件走 addEventListener */ }
    var types = ['task:created', 'task:started', 'task:running', 'task:paused', 'task:resumed', 'task:completed', 'task:failed', 'task:cancelled', 'task:deleted', 'crawl:page-fetched', 'crawl:page-failed', 'image:discovered', 'image:downloaded', 'image:duplicate', 'crawler:stats']
    types.forEach(function (t) {
      es.addEventListener(t, function (ev) {
        var data = {}
        try { data = JSON.parse(ev.data) } catch (e) { return }
        onEvent(t, data)
      })
    })
  }
  function setLive(on) {
    $('#liveDot').classList.toggle('on', !!on)
    $('#liveText').textContent = on ? '实时事件已连接' : '实时事件未连接'
  }
  var rerenderTimer = null
  function onEvent(type, data) {
    if (type.startsWith('task:')) {
      clearTimeout(rerenderTimer)
      rerenderTimer = setTimeout(function () {
        if (['dashboard', 'tasks', 'taskDetail'].indexOf(state.page) >= 0) render()
      }, 400)
      return
    }
    if (type === 'image:downloaded' || type === 'image:duplicate') {
      if (state.page === 'library') { /* 图片库靠手动刷新,避免滚动跳动 */ }
    }
  }

  /* ---------- 启动 ---------- */
  function boot() {
    window.addEventListener('hashchange', render)
    connectEvents()
    render()
    api('/api/system/health').then(function (h) {
      state.health = h
      $('#health').textContent = 'Node ' + h.node + ' · 内存 ' + h.memoryMB + 'MB · 运行 ' + h.uptimeSec + 's'
    }).catch(function (e) { $('#health').textContent = '后端不可用:' + e.message })
  }

  window.addEventListener('DOMContentLoaded', boot)
})()

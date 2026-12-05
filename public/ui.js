/* ImageHunter 2.0 任务中心前端(无构建、原生 JS) */
(function () {
  'use strict'

  var $ = function (sel, root) { return (root || document).querySelector(sel) }
  var state = {
    page: 'dashboard', taskId: '', tasks: [], assets: [], selected: new Set(),
    es: null, stats: null, logs: [], queue: [], health: null, filter: { q: '', format: '', sort: 'newest' },
  }

  /* 3.4 实时活动:数据库持久化 + SSE 增量 + 停滁检测 */
  var ACT = {
    taskId: '', items: [], byId: {}, lastId: 0, minId: 0, hasMore: false,
    stage: '', stageLabel: '', stageStatus: '', stageStartedAt: 0, status: '',
    lastAt: 0, count: 0, tokens: null, timer: null, traceTimer: null,
    follow: true, loading: false, initialLoaded: false,
  }
  var ACT_LABEL = {
    'task:created': '任务创建', 'task:stage': '阶段变化', 'task:running': '开始执行', 'task:completed': '任务完成',
    'task:failed': '任务失败', 'task:cancelled': '任务取消', 'task:paused': '暂停', 'task:resumed': '恢复',
    'task:interrupted': '服务中断', 'task:restarted': '重新执行', 'task:cancelling': '正在取消',
    'task:downloading': '图片下载', 'task:download-summary': '下载汇总',
    'nl:intent': '需求解析', 'nl:fallback': '降级', 'nl:task-created': '任务创建',
    'ai:started': 'AI 启动', 'ai:run': 'AI Run', 'ai:skipped': 'AI 未启动', 'ai:request': '模型请求',
    'ai:response': '模型返回', 'ai:action': 'AI Action', 'ai:decision': 'AI 决策', 'ai:search': '搜索汇总',
    'ai:inspect': '网页检查', 'ai:inspect:start': '开始检查', 'ai:tool': '工具调用', 'ai:finish': 'AI 结束',
    'ai:error': 'AI 错误', 'ai:budget': '预算停止', 'ai:rerank': 'AI 复核', 'ai:intent': 'AI 解析',
    'ai:coverage': '搜索覆盖',
    'search:start': '搜索开始', 'search:end': '搜索结束', 'search:error': '搜索失败',
    'source:discovered': '来源发现', 'source:candidate': '候选审核',
    'crawl:page-fetched': '抓取成功', 'crawl:page-failed': '抓取失败', 'crawl:page-discovered': '发现页面',
    'crawl:page-skipped': '跳过页面', 'crawl:done': '抓取结束', 'crawl:domain-dropped': '域名熔断',
    'image:discovered': '发现图片', 'image:filtered': '图片过滤', 'image:review': '待复核',
    'image:downloaded': '下载完成', 'image:duplicate': '重复图片', 'image:download-failed': '下载失败',
  }
  function actLabel(t) { return ACT_LABEL[t] || t }
  function statusPillStatus(st) {
    if (st === 'ok' || st === 'done' || st === 'accept') return '<span class="pill ok">成功</span>'
    if (st === 'failed' || st === 'error' || st === 'reject') return '<span class="pill bad">失败</span>'
    if (st === 'pending' || st === 'warn' || st === 'fallback') return '<span class="pill warn">待定</span>'
    if (st === 'cancelled') return '<span class="pill idle">取消</span>'
    return '<span class="pill idle">' + esc(st || '事件') + '</span>'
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
  function taskModeText(mode) {
    return { auto: '智能采集', site: '单网站', multi: '多网站', monitor: '持续监控', search: '多源搜索' }[mode] || mode || '—'
  }

  function statusPill(st) {
    var map = {
      CREATED: ['idle', '已创建'], QUEUED: ['run', '排队中'], RUNNING: ['run', '运行中'],
      PAUSED: ['warn', '已暂停'], RESUMING: ['warn', '恢复中'], COMPLETED: ['ok', '已完成'],
      FAILED: ['bad', '失败'], CANCELLED: ['idle', '已取消'], INTERRUPTED: ['bad', '服务中断'],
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
    return { page: parts[0] || 'create', id: parts[1] || '' }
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
    if (!isDetail && ACT.timer) { clearInterval(ACT.timer); ACT.timer = null; ACT.taskId = '' }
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
    if (!items || !items.length) return '<div class="empty">还没有任务。去「智能采集」输入需求,或到「手动建任务」粘贴已知 URL。</div>'
    var rows = items.map(function (t) {
      var live = (t.stats && t.stats.pagesFetched) || 0
      return '<tr data-task="' + esc(t.id) + '">' +
        '<td><a href="#/tasks/' + esc(t.id) + '">' + esc(t.name) + '</a><div class="mono">' + esc(t.id) + '</div></td>' +
        '<td>' + esc(taskModeText(t.mode)) + '</td>' +
        '<td>' + statusPill(t.status) + (t.stageLabel ? '<div class="mono" style="font-size:10.5px;color:var(--fg3)">' + esc(t.stageLabel) + '</div>' : '') + '</td>' +
        '<td>' + fmtNum(live) + ' 页</td>' +
        '<td class="mono">' + fmtTime(t.createdAt) + '</td>' +
        '<td>' + taskActions(t) + '</td>' +
        '</tr>'
    }).join('')
    return '<table><thead><tr><th>任务</th><th>模式</th><th>状态</th><th>已抓页面</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table>'
  }

  function taskActions(t) {
    var id = esc(t.id)
    var seeds = (t.config && t.config.seedUrls) || []
    var canRerun = !!t.prompt && t.status !== 'RUNNING'
    var out = '<div class="row">'
    if (t.status === 'RUNNING') {
      out += btn('暂停', 'data-act="pause" data-id="' + id + '"')
      out += btn('取消', 'data-act="cancel" data-id="' + id + '" class="danger"')
    } else if (t.status === 'PAUSED') {
      out += btn('继续', 'data-act="resume" data-id="' + id + '" class="primary"')
      out += btn('取消', 'data-act="cancel" data-id="' + id + '" class="danger"')
    } else if (t.status === 'INTERRUPTED') {
      out += btn('恢复/重跑', 'data-act="resume" data-id="' + id + '" class="primary"')
    } else if (t.status === 'CREATED' || t.status === 'QUEUED') {
      out += seeds.length ? btn('启动', 'data-act="start" data-id="' + id + '" class="primary"') : btn('重新执行搜索', 'data-act="rerun-search" data-id="' + id + '" class="primary"')
    } else if (t.status === 'FAILED' || t.status === 'CANCELLED') {
      out += seeds.length ? btn('启动', 'data-act="start" data-id="' + id + '" class="primary"') : btn('重新执行搜索', 'data-act="rerun-search" data-id="' + id + '" class="primary"')
      if (t.status === 'FAILED') out += btn('重试失败项', 'data-act="retry" data-id="' + id + '"')
    } else if (t.status === 'COMPLETED') {
      out += btn('重试失败项', 'data-act="retry" data-id="' + id + '"')
      out += '<a class="mono" href="#/library/' + id + '">图片库</a>'
    }
    if (canRerun && (t.status === 'COMPLETED' || t.status === 'FAILED')) out += btn('重新执行搜索', 'data-act="rerun-search" data-id="' + id + '" class="ghost"')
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
          } else if (act === 'rerun-search') {
            await post('/api/tasks/' + id + '/rerun-search')
            toast('已重新执行搜索阶段', 'ok')
          } else {
            await post('/api/tasks/' + id + '/' + act)
            var label = { start: '已启动', pause: '已暂停', resume: '已继续', cancel: '已取消', retry: '已重试失败项', 'rerun-search': '已重新执行搜索' }[act] || '操作完成'
            toast(label, 'ok')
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

  /* ---------- 智能采集:自然语言入口 ---------- */
  var NL_EXAMPLES = [
    '伊蕾娜 4K 插画,只要 PNG,不要黑白的',
    '城市夜景壁纸,高清,不要有水印的',
    '20 张猫咪照片,排除狗',
    '复古胶片风格的人像摄影,1920x1080',
  ]

  views.create = async function () {
    setCrumbs('智能采集')
    var status = null
    try { status = await api('/api/ai/status') } catch (e) { status = null }
    var st = (status && status.status) || {}
    var aiLine = st.configured
      ? 'AI 解析:<b>' + esc((st.defaultProvider && st.defaultProvider.name) || '已配置') + ' · ' + esc((st.defaultProvider && st.defaultProvider.model) || '') + '</b>'
      : '未配置 AI,将使用<b>规则解析</b>(<a href="#/settings">去设置</a>)'
    $('#view').innerHTML =
      '<div class="hero"><h2>告诉我你想要什么图片</h2>' +
      '<p>不需要输入网址。系统会解析需求 → 自动发现来源 → 递归抓取 → 规则筛选 → 下载归档。</p>' +
      '<textarea id="nl-prompt" placeholder="例如:找 20 张伊蕾娜的 4K 插画,只要 PNG,不要黑白的"></textarea>' +
      '<div class="chips">' + NL_EXAMPLES.map(function (e) { return '<span class="chip" data-ex="' + esc(e) + '">' + esc(e) + '</span>' }).join('') + '</div>' +
      '<div class="row" style="margin-top:14px"><button class="primary" id="nl-parse">解析需求</button>' +
      '<label class="reason" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="nl-proxy" style="width:auto"> 走代理抓取</label>' +
      '<label class="reason">轮次 <input id="nl-rounds" type="number" min="1" max="8" value="4" style="width:54px"></label>' +
      '<label class="reason">查询 <input id="nl-searches" type="number" min="1" max="40" value="16" style="width:54px"></label>' +
      '<label class="reason">检查 <input id="nl-inspects" type="number" min="2" max="20" value="6" style="width:54px"></label>' +
      '<label class="reason">Token <input id="nl-tokens" type="number" min="5000" max="500000" step="5000" value="60000" style="width:84px"></label>' +
      '<label class="reason" style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="nl-inspect" checked style="width:auto"> 允许检查网页</label>' +
      '<span class="mono" id="nl-ai">' + aiLine + '</span></div></div>' +
      '<div id="nl-result"></div>'

    document.querySelectorAll('.chip[data-ex]').forEach(function (el) {
      el.onclick = function () { $('#nl-prompt').value = el.getAttribute('data-ex') }
    })

    var parse = async function () {
      var prompt = $('#nl-prompt').value.trim()
      if (!prompt) { toast('先描述一下想要的图片', 'bad'); return }
      $('#nl-parse').disabled = true
      $('#nl-result').innerHTML = '<div class="panel"><div class="empty">解析中…</div></div>'
      try {
        var r = await post('/api/nl/parse', { prompt: prompt })
        renderIntentPreview(prompt, r)
      } catch (err) {
        $('#nl-result').innerHTML = '<div class="panel"><h3>解析失败</h3><div class="mono">' + esc(err.message) + '</div></div>'
        $('#nl-parse').disabled = false
      }
    }
    $('#nl-parse').onclick = parse
    $('#nl-prompt').onkeydown = function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') parse() }
  }

  function renderIntentPreview(prompt, r) {
    var it = r.intent || {}
    var meta = r.meta || {}
    var srcLine = meta.source === 'ai'
      ? 'AI' + (meta.cached ? '(缓存)' : '') + ' · ' + (meta.latencyMs || 0) + 'ms'
      : '规则解析' + (meta.warnings && meta.warnings.length ? '(AI 不可用)' : '')
    var tags = (it.styles || []).map(function (s) { return '<span class="tag">' + esc(s) + '</span>' }).join('')
    var qs = (r.queries || []).map(function (q) { return '<span class="tag">' + esc(q.q) + '</span>' }).join('')
    var warns = (meta.warnings || []).map(function (w) { return '<div class="reason">⚠ ' + esc(w.message) + '</div>' }).join('')
    var notes = (it.notes || []).map(function (n) { return '<div class="reason">⚠ ' + esc(n) + '</div>' }).join('')

    var html = '<div class="panel"><h3>需求理解 <small>' + esc(srcLine) + '</small></h3>' +
      '<div class="intent-grid">' +
      field('主体', '<input id="nl-subject" value="' + esc(it.subject || '') + '">') +
      field('关键词(逗号分隔)', '<input id="nl-keywords" value="' + esc((it.keywords || []).join(', ')) + '">') +
      field('排除词(逗号分隔)', '<input id="nl-exclude" value="' + esc((it.exclude || []).join(', ')) + '">') +
      field('数量', '<input id="nl-max" type="number" min="1" max="500" value="' + (it.maxImages || 40) + '">') +
      field('最小宽 × 高', '<div class="row"><input id="nl-w" type="number" min="0" value="' + (it.minWidth || 0) + '" style="width:100px"> × <input id="nl-h" type="number" min="0" value="' + (it.minHeight || 0) + '" style="width:100px"></div>') +
      field('格式(逗号分隔)', '<input id="nl-formats" value="' + esc((it.formats || []).join(', ')) + '">') +
      field('筛选严格度 ' + (it.relevanceThreshold || 0.35), '<input id="nl-th" type="range" min="0" max="0.9" step="0.05" value="' + (it.relevanceThreshold || 0.35) + '">') +
      field('类型', '<div>' + esc(it.mediaType || 'any') + '</div>') +
      '</div>' +
      '<div style="margin-top:12px">' + tags + '</div>' +
      '<div style="margin-top:8px"><div class="reason">检索式:</div>' + qs + '</div>' +
      notes + warns +
      '<div class="row" style="margin-top:14px"><button class="primary" id="nl-start">发现来源并开始采集</button>' +
      '<span class="reason">会先调用图源搜索发现候选站点,再自动建任务抓取。</span></div></div>'
    $('#nl-result').innerHTML = html
    $('#nl-parse').disabled = false

    var th = $('#nl-th')
    th.oninput = function () { th.parentNode.parentNode.querySelector('label').textContent = '筛选严格度 ' + th.value }

    $('#nl-start').onclick = async function () {
      var btn = $('#nl-start')
      btn.disabled = true
      btn.textContent = '正在创建任务…'
      var overrides = {
        useProxy: !!($('#nl-proxy') && $('#nl-proxy').checked),
        intent: {
          subject: $('#nl-subject').value.trim(),
          keywords: splitList($('#nl-keywords').value),
          exclude: splitList($('#nl-exclude').value),
          minWidth: Number($('#nl-w').value) || 0,
          minHeight: Number($('#nl-h').value) || 0,
          formats: splitList($('#nl-formats').value).map(function (f) { return f.toUpperCase() }),
          relevanceThreshold: Number(th.value) || 0.35,
        },
        maxImages: Number($('#nl-max').value) || 40,
        agent: {
          maxRounds: Number($('#nl-rounds').value) || 4,
          maxSearches: Number($('#nl-searches').value) || 16,
          maxInspects: Number($('#nl-inspects').value) || 6,
          tokenBudget: Number($('#nl-tokens').value) || 60000,
          allowInspect: !!($('#nl-inspect') && $('#nl-inspect').checked),
        },
      }
      try {
        var out = await post('/api/nl/tasks', { prompt: prompt, overrides: overrides })
        var tid = out.taskId || (out.task && out.task.id)
        toast('任务已创建,AI 搜索与采集在后台执行', 'ok')
        if (tid) location.hash = '#/tasks/' + tid
        else btn.textContent = '任务已创建'
      } catch (err) {
        toast('创建失败:' + err.message, 'bad')
        btn.disabled = false
        btn.textContent = '发现来源并开始采集'
        if (err.message.indexOf('没有发现可用来源') >= 0) {
          $('#nl-result').insertAdjacentHTML('beforeend', '<div class="panel"><div class="reason">搜索没有返回带来源页的结果。可检查网络/图源设置,或改用手动建任务粘贴已知 URL。</div></div>')
        }
      }
    }
  }

  function field(label, control) {
    return '<div class="field"><label>' + esc(label) + '</label>' + control + '</div>'
  }
  function splitList(s) {
    return String(s || '').split(/[,，、\s]+/).map(function (x) { return x.trim() }).filter(Boolean)
  }

  /* ---------- 新建任务 ---------- */
  var MODES = [
    { id: 'site', name: '单网站递归', desc: '从一个 URL 出发,递归发现页面与图片' },
    { id: 'multi', name: '多网站探索', desc: '多个种子 URL 并行,各自独立队列' },
    { id: 'monitor', name: '持续监控', desc: '保留配置,后续可定时增量采集' },
    { id: 'search', name: '多源搜索', desc: '打开多引擎图片搜索' },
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
      '<div class="field"><label>JS 渲染兜底</label><select id="f-browser"><option value="0"' + (d.useBrowserFallback === false ? ' selected' : '') + '>否,只走 HTTP</option><option value="1"' + (d.useBrowserFallback !== false ? ' selected' : '') + '>是,内容稀薄时用无头浏览器渲染</option></select></div>' +
      '<div class="field"><label>单任务浏览器渲染上限</label><input id="f-browser-max" type="number" min="0" max="200" value="' + (d.maxBrowserRenders == null ? 20 : d.maxBrowserRenders) + '"></div>' +
      '<div class="field"><label>浏览器页面等待(毫秒)</label><input id="f-browser-wait" type="number" min="500" max="20000" value="' + (d.browserWaitMs || 2500) + '"></div>' +
      '<div class="field"><label>网络通道</label><select id="f-proxy"><option value="0">直连(默认)</option><option value="1">使用设置中的代理</option></select></div>' +
      '</div><div class="row" style="margin-top:16px"><button class="primary" id="f-submit">创建并启动</button><span class="mono" id="f-hint"></span></div></div>'

    $('#view').innerHTML = html
    var mode = 'site'
    document.querySelectorAll('#modes .mode').forEach(function (el) {
      el.onclick = function () {
        document.querySelectorAll('#modes .mode').forEach(function (x) { x.classList.remove('sel') })
        el.classList.add('sel')
        mode = el.getAttribute('data-mode')
        if (mode === 'search') $('#f-hint').innerHTML = '多源图片搜索请使用 <a href="/search.html">快速搜索页</a>'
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
        maxBrowserRenders: +$('#f-browser-max').value,
        browserWaitMs: +$('#f-browser-wait').value,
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
    var seeds = (task.config && task.config.seedUrls) || []
    var modeLabel = { auto: '智能采集', site: '单网站递归', multi: '多网站探索', monitor: '持续监控', search: '多源搜索' }[task.mode] || task.mode
    var stopLabel = (function (r) {
      var map = { 'max-pages': '达到页面上限', 'max-candidates': '达到候选上限', 'target-reached': '达到目标数量', drained: '队列已排空', stalled: '长时间无进展', cancelled: '用户取消' }
      if (!r) return task.errorMessage || '—'
      if (map[r]) return map[r]
      if (String(r).indexOf('error:') === 0) return '采集异常:' + String(r).slice(6).slice(0, 120)
      return r
    })(live.stopReason)
    var html = '<div class="panel"><h3><span class="row">' + esc(task.name) +
      ' <span id="task-status-pill">' + statusPill(task.status) + '</span>' +
      (task.stageLabel && ['done', 'cancelled', 'failed'].indexOf(task.stage) < 0 ? ' <span class="pill run" id="task-stage-pill">' + esc(task.stageLabel) + '</span>' : '') +
      '</span><small class="mono">' + esc(task.id) + '</small></h3>'
    html += '<div class="cards">' +
      stat('已抓页面', fmtNum(live.pagesFetched || 0), '正式种子 ' + fmtNum(seeds.length) + ' · 待抓 ' + fmtNum(queue.pending || 0)) +
      stat('图片记录', fmtNum(assets.total || 0), '通过 ' + fmtNum(assets.passed || 0) + ' · 待复核 ' + fmtNum(assets.review || 0) + ' · 被过滤 ' + fmtNum(assets.filtered || 0)) +
      stat('失败', fmtNum(live.pagesFailed || 0), 'robots 拦截 ' + fmtNum(live.pagesSkippedByRobots || 0)) +
      stat('速度', (live.pagesPerSecond || 0) + ' 页/秒', '用时 ' + dur(live.elapsedMs || 0)) +
      '</div>'
    html += '<dl class="kv">' +
      '<dt>模式</dt><dd>' + esc(modeLabel) + '</dd>' +
      '<dt>种子</dt><dd class="mono">' + (seeds.length ? seeds.map(esc).join('<br>') : '<span class="reason">尚未发现正式来源(AI 搜索中,或候选未通过准入)</span>') + '</dd>' +
      '<dt>允许域名</dt><dd class="mono">' + ((task.config.allowedDomains || []).length ? task.config.allowedDomains.map(esc).join(', ') : '—') + '</dd>' +
      '<dt>限制</dt><dd>深度 ' + task.config.maxDepth + ' · 页面 ' + task.config.maxPages + ' · 图片 ' + task.config.maxImages + ' · 并发 ' + task.config.concurrency + '/' + task.config.perDomainConcurrency + ' · 浏览器渲染 ' + (task.config.maxBrowserRenders == null ? 20 : task.config.maxBrowserRenders) + '</dd>' +
      '<dt>停止原因</dt><dd>' + esc(stopLabel) + '</dd>' +
      '</dl>'
    html += '<div class="row" style="margin-top:14px">' + taskActions(task) + '</div></div>'

    html += livePanel(task)

    if (task.intent) {
      html += intentPanel(task)
      html += '<details class="panel advanced"><summary><b>高级诊断</b> <small>AI 动作 / 查询 / 覆盖 / 证据 / Token(展开查看)</small></summary>'
      if (task.config && task.config.agent && task.config.agent.enabled) html += '<div class="panel"><h3>AI 搜索轨迹 <small>轮次 / 查询 / 检查 / Token</small></h3><div id="ai-trace-box"><div class="empty">加载中…</div></div></div>'
      html += '<div class="panel"><h3>搜索覆盖与候选证据 <small>覆盖状态 · Provider 效果 · 准入漏斗 · 候选证据</small></h3><div id="diag-box"><div class="empty">加载中…</div></div></div>'
      html += '</details>'
    }

    html += '<div class="panel"><h3>抓取队列 <small>按优先级排序</small></h3><div id="queue-box"><div class="empty">加载中…</div></div></div>'
    html += '<div class="panel"><h3>日志 <a href="#/logs/' + esc(id) + '" class="mono">查看全部 →</a></h3><div id="log-box"><div class="empty">加载中…</div></div></div>'
    $('#view').innerHTML = html
    bindTaskActions()
    initLive(task)

    var q = await api('/api/tasks/' + id + '/queue?limit=60')
    $('#queue-box').innerHTML = queueTable(q.items)
    var logs = await api('/api/tasks/' + id + '/logs?limit=20')
    $('#log-box').innerHTML = logList(logs.items)

    if (task.intent) {
      try {
        var diag = await api('/api/nl/tasks/' + id + '/diagnostics')
        $('#diag-box').innerHTML = renderDiagnostics(diag)
        if ($('#ai-trace-box')) {
          try {
            var tr = await api('/api/tasks/' + id + '/ai-trace')
            $('#ai-trace-box').innerHTML = renderAiTrace(tr)
          } catch (e2) { $('#ai-trace-box').innerHTML = '<div class="empty">' + esc(e2.message) + '</div>' }
        }
      } catch (err) {
        $('#diag-box').innerHTML = '<div class="empty">' + esc(err.message) + '</div>'
      }
    }
  }

  function intentPanel(task) {
    var it = task.intent || {}
    var saved = task.config || {}
    var kw = (it.keywords || []).map(function (k) { return '<span class="tag">' + esc(k) + '</span>' }).join('')
    var ex = (it.exclude || []).map(function (k) { return '<span class="tag bad">' + esc(k) + '</span>' }).join('')
    var styles = (it.styles || []).map(function (k) { return '<span class="tag">' + esc(k) + '</span>' }).join('')
    return '<div class="panel"><h3>需求理解 <small>评分方法:文本与元数据规则,非视觉识别</small></h3>' +
      '<dl class="kv">' +
      '<dt>原始描述</dt><dd>' + esc(task.prompt || '—') + '</dd>' +
      '<dt>主体</dt><dd><b>' + esc(it.subject || '—') + '</b></dd>' +
      '<dt>关键词</dt><dd>' + (kw || '—') + '</dd>' +
      '<dt>排除</dt><dd>' + (ex || '—') + '</dd>' +
      '<dt>风格/类型</dt><dd>' + (styles || '—') + ' ' + ((it.styles || []).indexOf(it.mediaType) >= 0 ? '' : esc(it.mediaType || 'any')) + '</dd>' +
      '<dt>尺寸要求</dt><dd>' + (it.minWidth || 0) + ' × ' + (it.minHeight || 0) + ' · 格式 ' + ((it.formats || []).join(', ') || '不限') + '</dd>' +
      '<dt>筛选阈值</dt><dd>' + (saved.relevanceThreshold || it.relevanceThreshold || 0.35) + '</dd>' +
      '<dt>识别方式</dt><dd>' + (it.source === 'ai' ? 'AI 解析' : '规则解析') + '</dd>' +
      '</dl></div>'
  }


  /* ---------- 3.4 任务实时活动 ---------- */
  function livePanel(task) {
    return '<div class="panel" id="live-panel"><h3>实时活动 <small>数据库持久化 · SSE 增量 · 刷新/断线可恢复</small></h3>' +
      '<div class="cards">' +
      '<div class="card-stat"><div class="k">当前阶段</div><div class="v" id="act-stage">' + esc(task.stageLabel || task.stage || '—') + '</div><div class="s" id="act-stage-dur">—</div></div>' +
      '<div class="card-stat"><div class="k">最后活动</div><div class="v" id="act-last">—</div><div class="s" id="act-last-type">—</div></div>' +
      '<div class="card-stat"><div class="k">活动记录</div><div class="v" id="act-count">—</div><div class="s">已持久化到数据库</div></div>' +
      '<div class="card-stat"><div class="k">AI Token</div><div class="v" id="act-tokens">—</div><div class="s" id="act-tokens-sub">API 调用 / 缓存命中</div></div>' +
      '</div>' +
      '<div id="act-stall" class="stall" hidden></div>' +
      '<div class="row" style="margin:10px 0">' +
      '<label class="reason" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="act-follow" checked style="width:auto"> 自动跟随最新</label>' +
      '<button id="act-refresh">刷新</button><button id="act-older">加载更早</button>' +
      '<span class="spacer"></span><span class="mono" id="act-state">—</span></div>' +
      '<div class="acts" id="act-list"><div class="empty">加载中…</div></div>' +
      '<details class="act-details" id="act-ai"><summary>AI 输出(模型返回 / Action JSON / 工具调用链)</summary><div id="act-ai-body"><div class="empty">加载中…</div></div></details>' +
      '</div>'
  }

  function initLive(task) {
    ACT.taskId = task.id
    ACT.status = task.status || ''
    ACT.stage = task.stage || ''
    ACT.stageLabel = task.stageLabel || task.stage || ''
    ACT.stageStatus = task.stageStatus || ''
    ACT.stageStartedAt = Date.parse(task.stageStartedAt || task.createdAt || '') || Date.now()
    ACT.items = []; ACT.byId = {}; ACT.lastId = 0; ACT.minId = 0; ACT.hasMore = false
    ACT.count = (task.activity && task.activity.count) || 0
    ACT.lastAt = task.activity && task.activity.last ? (Date.parse(task.activity.last.at) || 0) : 0
    ACT.follow = true; ACT.initialLoaded = false; ACT.tokens = null
    var list = $('#act-list')
    if (list) {
      list.innerHTML = '<div class="empty">加载活动…</div>'
      list.onclick = function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest('[data-toggle]') : null
        if (!b) return
        var x = $('#act-x-' + b.getAttribute('data-toggle'))
        if (!x) return
        x.hidden = !x.hidden
        b.textContent = x.hidden ? '详情' : '收起'
      }
    }
    var follow = $('#act-follow')
    if (follow) follow.onchange = function () { ACT.follow = follow.checked; if (ACT.follow) renderActList() }
    var rf = $('#act-refresh'); if (rf) rf.onclick = function () { loadActivities(true); loadTrace() }
    var older = $('#act-older'); if (older) older.onclick = function () { loadOlder() }
    updateLiveMeta()
    updateActState()
    loadActivities(true)
    loadTrace()
    if (ACT.timer) clearInterval(ACT.timer)
    ACT.timer = setInterval(tickLive, 5000)
  }

  async function loadActivities(reset) {
    if (!ACT.taskId) return
    ACT.loading = true
    try {
      var d = await api('/api/tasks/' + ACT.taskId + '/activities?order=desc&limit=80')
      ACT.items = d.items || []
      ACT.byId = {}
      for (var i = 0; i < ACT.items.length; i++) ACT.byId[ACT.items[i].eventId] = ACT.items[i]
      ACT.count = d.count || ACT.items.length
      ACT.hasMore = !!d.hasMore
      ACT.lastId = ACT.items.length ? ACT.items[0].eventId : 0
      ACT.minId = ACT.items.length ? ACT.items[ACT.items.length - 1].eventId : 0
      if (d.stage) { ACT.stage = d.stage; ACT.stageLabel = d.stageLabel || ACT.stageLabel || d.stage }
      if (d.stageStatus) ACT.stageStatus = d.stageStatus
      if (d.stageStartedAt) ACT.stageStartedAt = Date.parse(d.stageStartedAt) || ACT.stageStartedAt
      if (d.taskStatus) ACT.status = d.taskStatus
      if (ACT.items.length) ACT.lastAt = Date.parse(ACT.items[0].at) || ACT.lastAt
      ACT.initialLoaded = true
      renderActList()
      updateLiveMeta()
      renderAiFromActivities()
    } catch (err) {
      var list = $('#act-list')
      if (list) list.innerHTML = '<div class="empty">活动加载失败:' + esc(err.message) + '</div>'
    } finally {
      ACT.loading = false
      updateActState()
    }
  }

  async function loadOlder() {
    if (!ACT.taskId || ACT.loading || !ACT.hasMore || !ACT.minId) { toast('没有更早的活动了'); return }
    ACT.loading = true
    try {
      var d = await api('/api/tasks/' + ACT.taskId + '/activities?before=' + ACT.minId + '&order=desc&limit=100')
      var merged = d.items || []
      for (var i = 0; i < merged.length; i++) {
        if (!ACT.byId[merged[i].eventId]) { ACT.items.push(merged[i]); ACT.byId[merged[i].eventId] = merged[i] }
      }
      if (merged.length) ACT.minId = merged[merged.length - 1].eventId
      ACT.hasMore = !!d.hasMore
      renderActList()
      updateLiveMeta()
    } catch (err) { toast('加载更早活动失败:' + err.message, 'bad') }
    finally { ACT.loading = false; updateActState() }
  }

  function actRow(a) {
    var bad = a.ok === false || a.status === 'failed' || a.status === 'error' || a.status === 'reject'
    var obj = a.objectId && /^https?:/i.test(String(a.objectId))
      ? ' <a class="mono" href="' + esc(a.objectId) + '" target="_blank" rel="noreferrer">打开</a>' : ''
    return '<div class="act-row' + (bad ? ' bad' : '') + '" data-eid="' + a.eventId + '">' +
      '<span class="act-time mono">' + fmtTime(a.at) + '</span>' +
      '<span class="act-pill">' + statusPillStatus(a.status || (a.ok === false ? 'failed' : (a.ok === true ? 'ok' : ''))) + '</span>' +
      '<span class="act-type">' + esc(actLabel(a.type)) + '</span>' +
      '<span class="act-stage mono">' + esc(a.stageLabel || a.stage || '') + '</span>' +
      '<div class="act-msg">' + esc(a.message || a.error || a.type) + obj +
      (a.durationMs ? ' <span class="mono">' + dur(a.durationMs) + '</span>' : '') +
      (a.error && a.message && String(a.message).indexOf(String(a.error)) < 0 ? '<div class="reason">' + esc(a.error) + '</div>' : '') +
      '</div>' +
      '<button class="act-toggle" data-toggle="' + a.eventId + '">详情</button>' +
      '<div class="act-extra" id="act-x-' + a.eventId + '" hidden><pre>' + esc(actDetail(a)) + '</pre></div>' +
      '</div>'
  }

  function actDetail(a) {
    var d = a.data || {}
    var pick = { type: a.type, status: a.status, stage: a.stage, at: a.at }
    ;['action', 'request', 'raw', 'input', 'result', 'tool', 'evidence', 'error', 'errors', 'query', 'engines',
      'results', 'newCandidates', 'duplicates', 'httpStatus', 'url', 'candidateId', 'assetId', 'counts', 'usage',
      'reason', 'decision', 'plan', 'round', 'title', 'description', 'textSummary', 'images', 'links', 'failure'].forEach(function (k) {
      if (d[k] !== undefined && d[k] !== null) pick[k] = d[k]
    })
    var text
    try { text = JSON.stringify(pick, null, 2) } catch (e) { text = String(d) }
    return text.slice(0, 6000)
  }

  function renderActList() {
    var list = $('#act-list')
    if (!list) return
    if (!ACT.items.length) { list.innerHTML = '<div class="empty">暂无活动记录</div>'; return }
    var rows = []
    for (var i = 0; i < ACT.items.length && i < 160; i++) rows.push(actRow(ACT.items[i]))
    list.innerHTML = rows.join('')
    updateLiveMeta()
  }

  function ingestActivity(type, data) {
    if (!ACT.taskId || !data || !data.eventId) return
    if (ACT.byId[data.eventId]) return
    var a = data
    ACT.byId[a.eventId] = a
    ACT.items.unshift(a)
    ACT.count = Math.max(ACT.count + 1, ACT.items.length)
    ACT.lastId = Math.max(ACT.lastId, a.eventId)
    ACT.lastAt = Date.parse(a.at) || Date.now()
    if (ACT.items.length > 300) {
      var drop = ACT.items.pop()
      delete ACT.byId[drop.eventId]
    }
    if (type === 'task:stage') {
      ACT.stage = data.stage || ACT.stage
      ACT.stageLabel = data.stageLabel || data.stage || ACT.stageLabel
      ACT.stageStatus = data.status || 'running'
      ACT.stageStartedAt = Date.parse(data.at) || Date.now()
      var pill = $('#task-stage-pill')
      if (pill) pill.textContent = ACT.stageLabel
    }
    if (type === 'task:completed' || type === 'task:failed' || type === 'task:cancelled' || type === 'task:interrupted' || type === 'task:download-summary') {
      ACT.status = type === 'task:completed' || type === 'task:download-summary' ? 'COMPLETED' : (type === 'task:failed' ? 'FAILED' : (type === 'task:cancelled' ? 'CANCELLED' : 'INTERRUPTED'))
      var sp = $('#task-status-pill')
      if (sp) sp.innerHTML = statusPill(ACT.status)
      if (data.stage) { ACT.stage = data.stage; ACT.stageLabel = data.stageLabel || data.stage }
    }
    if (type === 'task:running' || type === 'task:resumed') {
      ACT.status = 'RUNNING'
      var sp2 = $('#task-status-pill')
      if (sp2) sp2.innerHTML = statusPill(ACT.status)
    }
    if (ACT.follow && ACT.initialLoaded) {
      var list = $('#act-list')
      if (list) {
        if (list.querySelector('.empty')) list.innerHTML = ''
        list.insertAdjacentHTML('afterbegin', actRow(a))
        while (list.children.length > 180) list.removeChild(list.lastElementChild)
      }
    }
    if (type === 'ai:action') appendAiAction(data)
    if (type === 'source:candidate' || type === 'ai:inspect' || type === 'ai:search') appendAiFromEvent(a)
    updateLiveMeta()
    updateActState()
  }

  function updateLiveMeta() {
    var stage = $('#act-stage'); if (stage) stage.textContent = ACT.stageLabel || ACT.stage || '—'
    var sd = $('#act-stage-dur')
    if (sd) sd.textContent = ACT.stageStartedAt ? '已持续 ' + dur(Date.now() - ACT.stageStartedAt) : '—'
    var last = $('#act-last'); if (last) last.textContent = ACT.lastAt ? fmtTime(new Date(ACT.lastAt).toISOString()) : '—'
    var lt = $('#act-last-type')
    if (lt) lt.textContent = ACT.items.length ? (actLabel(ACT.items[0].type) + (ACT.count > ACT.items.length ? ' · 共 ' + fmtNum(ACT.count) + ' 条' : '')) : '—'
    var c = $('#act-count'); if (c) c.textContent = fmtNum(ACT.count)
    var tk = $('#act-tokens'); var tks = $('#act-tokens-sub')
    if (tk) {
      var u = ACT.tokens
      if (u) {
        tk.textContent = fmtNum((u.promptTokens || 0) + (u.completionTokens || 0))
        if (tks) tks.textContent = 'API ' + fmtNum(u.apiCalls == null ? u.calls : u.apiCalls) + ' 次 · 缓存 ' + fmtNum(u.cachedCalls || 0) + ' · P ' + fmtNum(u.promptTokens || 0) + ' / C ' + fmtNum(u.completionTokens || 0)
      } else { tk.textContent = '—'; if (tks) tks.textContent = '本任务没有 AI 调用' }
    }
  }

  function updateActState() {
    var el = $('#act-state'); if (!el) return
    var running = ACT.status === 'RUNNING' || ACT.status === 'QUEUED' || ACT.status === 'CREATED' || ACT.status === 'RESUMING'
    el.textContent = (running ? '实时更新中' : '任务已结束') + ' · 已载入 ' + fmtNum(ACT.items.length) + ' 条'
  }

  function tickLive() {
    if (!ACT.taskId || state.page !== 'taskDetail') return
    updateLiveMeta()
    updateActState()
    var stall = $('#act-stall')
    if (!stall) return
    var running = ACT.status === 'RUNNING' || ACT.status === 'QUEUED' || ACT.status === 'RESUMING' || ACT.status === 'CREATED'
    if (!running) { stall.hidden = true; return }
    var now = Date.now()
    var elapsed = ACT.stageStartedAt ? now - ACT.stageStartedAt : 0
    var since = ACT.lastAt ? now - ACT.lastAt : elapsed
    if (since <= 60000) { stall.hidden = true; return }
    var msg = '当前阶段「' + (ACT.stageLabel || '未知') + '」已持续 ' + dur(elapsed) + ',最后一次活动在 ' + dur(since) + ' 前。'
    if (ACT.stage === 'agent-planning' || ACT.stage === 'refine') msg += '可能正在等待 AI API 响应。'
    else if (ACT.stage === 'search') msg += '可能正在等待搜索引擎或网络响应。'
    else if (ACT.stage === 'inspect') msg += '可能正在等待目标网页响应。'
    else msg += '可能正在等待网络请求或任务队列。'
    msg += ' 若长时间没有变化,可暂停/取消;系统不会用虚构进度保活。'
    stall.hidden = false
    stall.textContent = '⚠ ' + msg
  }

  async function loadTrace() {
    if (!ACT.taskId) return
    try {
      var tr = await api('/api/tasks/' + ACT.taskId + '/ai-trace')
      ACT.tokens = tr.usage || null
      updateLiveMeta()
      var body = $('#act-ai-body')
      if (body) body.innerHTML = renderAiRuns(tr, 8)
      var oldBox = $('#ai-trace-box')
      if (oldBox) oldBox.innerHTML = renderAiTrace(tr)
    } catch (err) {
      var b = $('#act-ai-body'); if (b) b.innerHTML = '<div class="reason">AI 轨迹加载失败:' + esc(err.message) + '</div>'
    }
  }

  function appendAiAction(data) {
    var body = $('#act-ai-body'); if (!body) return
    if (body.querySelector('.empty')) body.innerHTML = ''
    var action = data.action || {}
    var html = '<details class="act-step" open><summary>' + esc('第 ' + (data.round || '?') + ' 轮 Action:' + (action.action || data.decision || '')) +
      ' · ' + fmtTime(data.at) + '</summary><pre>' + esc(JSON.stringify(action, null, 2).slice(0, 6000)) + '</pre></details>'
    body.insertAdjacentHTML('afterbegin', html)
    while (body.children.length > 12) body.removeChild(body.lastElementChild)
  }

  function appendAiFromEvent(a) {
    var body = $('#act-ai-body'); if (!body) return
    if (a.type === 'source:candidate') {
      if (body.querySelector('.empty')) body.innerHTML = ''
      var d = a.data || {}
      var html = '<div class="act-line">' + statusPillStatus(a.status || d.status) + ' <b>' + esc(d.title || a.objectId || '') + '</b> ' +
        '<span class="reason">' + esc(d.reason || '') + '</span>' +
        (d.evidence ? ' <span class="tag">证据 ' + esc(d.evidence.strength || '') + (d.evidence.verified ? '·已验证' : '·未验证') + '</span>' : '') + '</div>'
      body.insertAdjacentHTML('afterbegin', html)
      while (body.children.length > 30) body.removeChild(body.lastElementChild)
    }
  }

  function renderAiFromActivities() {
    var body = $('#act-ai-body'); if (!body) return
    var acts = ACT.items.filter(function (x) { return x.type === 'ai:action' || x.type === 'source:candidate' }).slice(0, 12)
    if (!acts.length) { body.innerHTML = '<div class="reason">还没有 AI Action 记录。</div>'; return }
    body.innerHTML = acts.map(function (a) {
      if (a.type === 'ai:action') return '<details class="act-step"><summary>' + esc('第 ' + (a.data && a.data.round) + ' 轮 Action') + '</summary><pre>' + esc(JSON.stringify((a.data && a.data.action) || {}, null, 2).slice(0, 6000)) + '</pre></details>'
      var d = a.data || {}
      return '<div class="act-line">' + statusPillStatus(d.status || a.status) + ' ' + esc(d.title || '') + '</div>'
    }).join('')
  }

  function statusPillSource(st) {
    var map = {
      accept: ['ok', '接受'], pending: ['warn', '待验证'], reject: ['bad', '拒绝'],
      'rate-limited': ['warn', '频率限制'], restricted: ['warn', '访问受限'],
      unreachable: ['idle', '不可访问'], legacy: ['idle', '未审查'],
    }
    var m = map[st] || ['idle', st || '未知']
    return '<span class="pill ' + m[0] + '">' + esc(m[1]) + '</span>'
  }

  function renderAiTrace(d) {
    var usage = (d && d.usage) || {}
    var head = '<div class="reason">模型调用 ' + fmtNum(usage.calls || 0) + ' 次 · 真实 API ' +
      fmtNum(usage.apiCalls == null ? usage.calls : usage.apiCalls) + ' 次 · 缓存命中 ' + fmtNum(usage.cachedCalls || 0) +
      ' · Prompt ' + fmtNum(usage.promptTokens || 0) + ' · Completion ' + fmtNum(usage.completionTokens || 0) + ' tokens</div>'
    return head + renderAiRuns(d, 5)
  }

  function renderAiRuns(d, limit) {
    var runs = (d && d.runs) || []
    if (!runs.length) {
      var agent = d && d.agent
      var why = agent && agent.enabled === false ? '(' + esc(agent.reason || 'AI 未启用') + ')' : ''
      return '<div class="empty">本任务未调用搜索代理 ' + why + '</div>'
    }
    var statusMap = {
      done: ['ok', '完成'], budget: ['warn', '预算收尾'], 'ai-error': ['bad', 'AI 失败'], timeout: ['warn', '超时'],
      'invalid-json': ['bad', '输出非法'], 'no-sources': ['warn', '无来源'], cancelled: ['idle', '已取消'], error: ['bad', '失败'],
    }
    var html = ''
    runs.slice(-(limit || 5)).forEach(function (r) {
      var sm = statusMap[r.status] || ['idle', r.status || '未知']
      html += '<div class="act-run"><div class="row">' +
        '<span class="pill ' + sm[0] + '">' + esc(sm[1]) + '</span>' +
        '<span class="mono">run ' + esc(r.id) + '</span>' +
        '<span class="mono">轮次 ' + fmtNum(r.rounds) + ' · 搜索 ' + fmtNum(r.searches) + ' · 检查 ' + fmtNum(r.inspects) + ' · tokens ' + fmtNum(r.totalTokens) + '</span>' +
        (r.providerId ? '<span class="tag">' + esc(r.providerId) + (r.model ? ' / ' + esc(r.model) : '') + '</span>' : '') +
        (r.promptVersion ? '<span class="tag">prompt ' + esc(r.promptVersion) + ' ' + esc(r.promptHash || '') + '</span>' : '') +
        '</div>'
      if (r.summary) html += '<div class="reason" style="margin-top:6px">' + esc(r.summary) + '</div>'
      if (r.error) html += '<div class="tag bad">' + esc(r.error) + '</div>'
      var steps = r.steps || []
      if (!steps.length) html += '<div class="reason">没有步骤记录(可能 AI 未真正调用)</div>'
      steps.forEach(function (s) {
        var title = '#' + s.round + ' ' + (s.action || '-') + ' · ' + (s.cached ? '缓存' : (s.ok ? 'OK' : '失败')) +
          ' · ' + fmtNum(s.latencyMs || 0) + 'ms · ' + fmtNum((s.promptTokens || 0) + (s.completionTokens || 0)) + ' tokens'
        html += '<details class="act-step"><summary>' + esc(title) + '</summary>'
        if (s.request) html += '<div class="mono">请求摘要<pre>' + esc(JSON.stringify(s.request, null, 2).slice(0, 2500)) + '</pre></div>'
        if (s.rawResponse) html += '<div class="mono">模型原始返回<pre>' + esc(String(s.rawResponse).slice(0, 5000)) + '</pre></div>'
        if (s.response && s.response.action) html += '<div class="mono">解析后的 Action JSON<pre>' + esc(JSON.stringify(s.response.action, null, 2).slice(0, 5000)) + '</pre></div>'
        else if (s.response) html += '<div class="mono">返回<pre>' + esc(JSON.stringify(s.response, null, 2).slice(0, 3500)) + '</pre></div>'
        if (s.toolInput) html += '<div class="mono">工具输入<pre>' + esc(JSON.stringify(s.toolInput, null, 2).slice(0, 3500)) + '</pre></div>'
        if (s.toolResult) html += '<div class="mono">工具真实结果<pre>' + esc(JSON.stringify(s.toolResult, null, 2).slice(0, 5000)) + '</pre></div>'
        if (s.error) html += '<div class="tag bad">' + esc(s.error) + '</div>'
        html += '</details>'
      })
      html += '</div>'
    })
    return html
  }

  function coveragePill(status, label) {
    var map = {
      'searched': ['ok', '已搜索'], 'partial': ['warn', '部分覆盖'], 'failed': ['bad', '搜索失败'],
      'no-tools': ['idle', '没有工具'], 'available-unsearched': ['warn', '有工具未搜索'],
      'budget-exhausted': ['warn', '预算不足'], 'not-applicable': ['idle', '不适用'],
      'unevaluated': ['idle', '未评估'], 'searching': ['run', '搜索中'],
    }
    var m = map[status] || ['idle', label || status || '—']
    return '<span class="pill ' + m[0] + '">' + esc(label || m[1]) + '</span>'
  }

  function renderCoverage(d) {
    var cov = d && d.coverage
    var ai = (d && d.aiFunnel) || {}
    var html = ''
    if (cov) {
      var t = cov.totals || {}
      html += '<div class="cards">' +
        stat('搜索方向', fmtNum(t.planned), '适用 ' + fmtNum(t.applicable) + ' · 有工具 ' + fmtNum(t.applicableWithTools == null ? t.applicable : t.applicableWithTools) + ' · 覆盖率 ' + (cov.coverageRate == null ? '—' : Math.round(cov.coverageRate * 100) + '%')) +
        stat('已搜索', fmtNum((t.searched || 0) + (t.partial || 0)), '部分 ' + fmtNum(t.partial) + ' · 失败 ' + fmtNum(t.failed)) +
        stat('未搜索', fmtNum(t.unsearched), '有工具但未执行') +
        stat('不可用/预算', fmtNum(t.noTools || 0) + ' / ' + fmtNum(t.budgetExhausted || 0), 'Provider ' + fmtNum(t.providersAvailable) + ' 个有记录') +
        '</div>'
      if (cov.gaps && cov.gaps.length) {
        html += '<div class="stall">覆盖缺口:' + cov.gaps.map(function (g) { return esc(g.label || g.id) }).join('、') + '</div>'
      }
      var dirs = cov.directions || []
      html += '<div class="reason" style="margin-top:8px">来源方向实际执行状态(来自真实 search 调用,不是模型自述)</div>'
      html += '<table><thead><tr><th>方向</th><th>适用</th><th>状态</th><th>可用 Provider</th><th>执行 Provider</th><th>查询</th><th>原始</th><th>新候选</th><th>接受</th><th>原因</th></tr></thead><tbody>' +
        dirs.map(function (x) {
          return '<tr><td>' + esc(x.label || x.id) + '</td><td>' + (x.applicable ? '是' : '否') + '</td>' +
            '<td>' + coveragePill(x.status, x.statusLabel) + '</td>' +
            '<td class="mono">' + esc((x.providers || []).join(',')) + '</td>' +
            '<td class="mono">' + esc((x.providersUsed || []).join(',')) + '</td>' +
            '<td>' + fmtNum((x.queries || []).length) + '</td><td>' + fmtNum(x.rawResults) + '</td>' +
            '<td>' + fmtNum(x.newCandidates) + '</td><td>' + fmtNum(x.accepted) + '</td>' +
            '<td class="reason">' + esc(x.reason || (x.errors && x.errors.length ? x.errors[0].error : '')) + '</td></tr>'
        }).join('') + '</tbody></table>'
      var ps = cov.providers || []
      if (ps.length) {
        html += '<div class="reason" style="margin-top:10px">Provider 实际效果</div>'
        html += '<table><thead><tr><th>Provider</th><th>类型</th><th>查询</th><th>成功</th><th>失败</th><th>原始结果</th><th>新候选</th><th>错误</th></tr></thead><tbody>' +
          ps.map(function (p) {
            return '<tr><td class="mono">' + esc(p.name || p.id) + '</td><td>' + esc(p.mode || '') + '</td>' +
              '<td>' + fmtNum(p.queries) + '</td><td>' + fmtNum(p.ok) + '</td><td>' + fmtNum(p.failed) + '</td>' +
              '<td>' + fmtNum(p.rawResults) + '</td><td>' + fmtNum(p.newCandidates) + '</td>' +
              '<td class="reason">' + esc((p.errors && p.errors[0] && p.errors[0].error) || '') + '</td></tr>'
          }).join('') + '</tbody></table>'
      }
    } else {
      html += '<div class="reason">本任务没有持久化的搜索覆盖报告(旧任务或规则模式)。</div>'
    }
    html += '<div class="reason" style="margin-top:10px">候选准入漏斗</div>'
    html += '<div class="cards">' +
      stat('AI 决策', fmtNum(ai.aiAccepted) + ' / ' + fmtNum(ai.aiPending) + ' / ' + fmtNum(ai.aiRejected), '接受 / 待验证 / 拒绝 · 未提及 ' + fmtNum(ai.aiUnmentioned) + ' · 强制收尾 ' + fmtNum(ai.aiForced)) +
      stat('本地审核', fmtNum(ai.localAccepted) + ' / ' + fmtNum(ai.localPending) + ' / ' + fmtNum(ai.localRejected), '接受 / 待验证 / 拒绝') +
      stat('修正', fmtNum(ai.localPromoted), 'AI 待验证→本地接受 · 降级 ' + fmtNum(ai.localDowngraded)) +
      stat('最终种子', fmtNum(ai.finalSeeds), '原始结果 ' + fmtNum(ai.rawResults) + ' · 去重候选 ' + fmtNum(ai.candidates)) +
      '</div>'
    return html
  }

  function renderDiagnostics(d) {
    if (!d) return '<div class="empty">没有诊断数据</div>'
    var c = d.conditions || {}
    var f = d.funnel || {}
    var counts = d.counts || {}
    var html = '<div class="coverage-report">' + renderCoverage(d) + '</div>'
    html += '<div class="cards" style="margin-bottom:3px">' +
      stat('候选网页', fmtNum(f.candidates), '接受 ' + fmtNum(f.accepted) + ' · 待验证 ' + fmtNum(f.pending) + ' · 拒绝 ' + fmtNum(f.rejected)) +
      stat('访问受限', fmtNum((f.rateLimited || 0) + (f.restricted || 0)), '429 ' + fmtNum(f.rateLimited) + ' · 403/robots ' + fmtNum(f.restricted)) +
      stat('正式种子', fmtNum(f.seeds), '不可访问 ' + fmtNum(f.unreachable)) +
      stat('入库图片', fmtNum(f.imagesStored), '抓取页面 ' + fmtNum(f.pagesFetched)) +
      '</div>'

    if (d.failure) html += '<div class="stall">失败/结束阶段:' + esc(d.failure.stage || '') + ' · ' + esc(d.failure.message || '') + '</div>'
    else if (d.stage) html += '<div class="reason">当前阶段:' + esc(d.stageLabel || d.stage) + ' · ' + esc(d.stageStatus || '') + '</div>'
    html += '<dl class="kv">' +
      '<dt>原始描述</dt><dd>' + esc(c.original || '—') + '</dd>' +
      '<dt>AI 解析主体</dt><dd>' + esc((c.ai && c.ai.subject) || '—') + '</dd>' +
      '<dt>人工修改</dt><dd>' + (c.manual ? esc(JSON.stringify(c.manual)) : '无') + '</dd>' +
      '<dt>最终执行条件</dt><dd class="mono">' + esc(JSON.stringify({ subject: c.effective && c.effective.subject, keywords: c.effective && c.effective.keywords, exclude: c.effective && c.effective.exclude, size: [(c.effective && c.effective.minWidth) || 0, (c.effective && c.effective.minHeight) || 0], formats: (c.effective && c.effective.formats) || [] })) + '</dd>' +
      '</dl>'

    var qs = (d.queries || []).map(function (q) {
      return '<span class="tag" title="' + esc((q.reasons || []).join(' / ')) + '">' + esc(q.q) + ' · ' + esc(q.kind) + '</span>'
    }).join('')
    html += '<div style="margin:10px 0"><div class="reason">实际执行查询:</div>' + (qs || '<span class="reason">无</span>') + '</div>'

    var items = d.candidates || []
    if (!items.length) {
      html += '<div class="empty">没有候选记录</div>'
      return html
    }
    if (d.aiFunnel || items.some(function (x) { return x.aiDecision; })) {
      var decRows = items.map(function (x) {
        var trace = (x.decisionTrace || []).map(function (t) { return t.layer + ':' + (t.decision || t.status || '') + (t.reason ? '(' + t.reason + ')' : '') }).join(' → ')
        return '<tr><td class="mono">' + esc(x.id) + '</td><td>' + esc((x.title || '').slice(0, 50)) + '</td>' +
          '<td>' + esc(x.aiDecision || '—') + '</td><td>' + esc(x.localDecision || '—') + '</td>' +
          '<td>' + statusPillSource(x.finalStatus || x.status) + '</td>' +
          '<td class="reason"><details><summary>查看理由/证据链</summary><pre>' + esc(JSON.stringify({ aiReason: x.aiReason, trace: x.decisionTrace, evidence: x.evidence, inspected: x.inspected }, null, 2).slice(0, 5000)) + '</pre></details></td></tr>'
      }).join('')
      html += '<div class="reason" style="margin-top:10px">候选决策链(AI → 本地 → 最终)</div><table><thead><tr><th>ID</th><th>标题</th><th>AI</th><th>本地</th><th>最终</th><th>理由/证据</th></tr></thead><tbody>' + decRows + '</tbody></table>'
    }
    var rows = items.map(function (x) {
      var ev = x.evidence || (x.reason && x.reason.admission) || null
      var evTag = ev
        ? '<span class="tag' + (ev.strength === 'conflict' ? ' bad' : '') + '" title="' + esc((ev.reasons || []).join(' / ')) + '">' + esc(ev.strength || '') + (ev.verified ? '·已验证' : '·未验证') + '</span>' + (ev.contradiction ? '<span class="tag bad">' + esc(ev.contradiction) + '</span>' : '')
        : '—'
      var insp = x.inspected
        ? '<span class="tag">HTTP ' + esc(x.inspected.httpStatus || '') + ' · ' + esc((x.inspected.title || '').slice(0, 22)) + '</span>'
        : '<span class="reason">未检查</span>'
      var reasonText = ((ev && ev.reasons) || (x.reason && x.reason.reasons) || []).join(' / ') || (x.reason && x.reason.access) || ''
      return '<tr><td>' + statusPillSource(x.status) + '</td><td class="mono">' + esc(x.domain) + '</td>' +
        '<td>' + esc((x.title || '').slice(0, 60)) + '</td>' +
        '<td class="mono">' + esc((x.query || '').slice(0, 28)) + '</td>' +
        '<td>' + esc(x.engine || '') + '</td><td>' + (x.rank == null ? '—' : x.rank) + '</td>' +
        '<td>' + (x.relevance == null ? '—' : Math.round(x.relevance * 100) + '%') + '</td>' +
        '<td>' + evTag + '</td><td>' + insp + '</td>' +
        '<td class="reason">' + esc(reasonText) + '</td></tr>'
    }).join('')
    html += '<table><thead><tr><th>状态</th><th>域名</th><th>标题</th><th>查询</th><th>来源</th><th>排名</th><th>相关度</th><th>证据</th><th>页面检查</th><th>依据</th></tr></thead><tbody>' + rows + '</tbody></table>'
    return html
  }

  function sourcesTable(items) {
    if (!items || !items.length) return '<div class="empty">没有来源记录</div>'
    var rows = items.map(function (s) {
      return '<tr><td class="mono">' + esc(s.domain) + '</td><td>' + (s.score == null ? '—' : s.score) + '</td>' +
        '<td class="mono">' + esc(s.url || '') + '</td><td class="mono">' + fmtTime(s.createdAt) + '</td></tr>'
    }).join('')
    return '<table><thead><tr><th>域名</th><th>来源分</th><th>种子/页面</th><th>发现时间</th></tr></thead><tbody>' + rows + '</tbody></table>'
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
      '<select id="lib-passed"><option value="passed" selected>只看通过筛选</option><option value="">全部结果(含待复核/被过滤)</option><option value="review">待复核(证据不足)</option><option value="filtered">只看被过滤</option></select>' +
      '<select id="lib-sort"><option value="newest">最新</option><option value="largest">体积最大</option><option value="widest">最宽</option></select>' +
      '<button id="lib-go" class="primary">筛选</button>' +
      '<span class="spacer"></span>' +
      '<button id="lib-dl">下载选中</button><span class="mono" id="lib-sel">已选 0</span>' +
      '</div><div class="reason" style="margin-top:6px">默认只显示通过相关性筛选的图片;待复核与被过滤的图片需要手动切换筛选查看。</div><div id="lib-grid" class="grid"><div class="empty">加载中…</div></div><div id="lib-more" class="row" style="margin-top:14px"></div></div>'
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
      var passed = $('#lib-passed').value
      if (passed === 'passed') url += '&passedOnly=true'
      if (passed === 'filtered') url += '&filteredOnly=true'
      if (passed === 'review') url += '&reviewFlag=low-confidence'
      var data = await api(url)
      if (!append) state.assets = []
      state.assets = state.assets.concat(data.items)
      var c = data.counts || {}
      var summary = '共 ' + data.total + ' 条'
      if (c.total != null) summary += ' · 通过 ' + c.passed + ' · 待复核 ' + c.review + ' · 被过滤 ' + c.filtered
      if (!state.assets.length && c.total) {
        $('#lib-grid').innerHTML = '<div class="empty">当前筛选下没有图片。这个任务共 ' + c.total + ' 条记录:通过 ' + c.passed + '、待复核 ' + c.review + '、被过滤 ' + c.filtered + '。<br><div class="row" style="justify-content:center;margin-top:10px"><button id="lib-show-review">查看待复核</button><button id="lib-show-all" class="primary">显示全部结果</button></div></div>'
        if ($('#lib-show-review')) $('#lib-show-review').onclick = function () { $('#lib-passed').value = 'review'; offset = 0; load(false) }
        if ($('#lib-show-all')) $('#lib-show-all').onclick = function () { $('#lib-passed').value = ''; offset = 0; load(false) }
      } else {
        $('#lib-grid').innerHTML = state.assets.length ? state.assets.map(assetTile).join('') : '<div class="empty">没有符合条件的结果</div>'
      }
      $('#lib-more').innerHTML = '<span class="mono">' + summary + '</span>' + (data.items.length >= 60 ? ' <button id="lib-next">加载更多</button>' : '')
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
      document.querySelectorAll('[data-fb]').forEach(function (el) {
        el.onclick = async function (ev) {
          ev.stopPropagation()
          var ok = el.getAttribute('data-fb') === '1'
          try {
            await post('/api/assets/' + el.getAttribute('data-id') + '/feedback', { relevant: ok })
            el.parentNode.innerHTML = '<span class="reason">已记录:' + (ok ? '相关' : '不相关') + '</span>'
          } catch (e) { toast('反馈失败:' + e.message, 'bad') }
        }
      })
      document.querySelectorAll('.tile input[data-id]').forEach(function (cb) {
        cb.onchange = function () {
          if (cb.checked) state.selected.add(cb.getAttribute('data-id'))
          else state.selected.delete(cb.getAttribute('data-id'))
          cb.closest('.tile').classList.toggle('sel', cb.checked)
          $('#lib-sel').textContent = '已选 ' + state.selected.size
        }
      })
    }
    ;['lib-task', 'lib-format', 'lib-passed', 'lib-sort'].forEach(function (fid) {
      var el = $('#' + fid)
      if (el) el.onchange = function () { offset = 0; load(false) }
    })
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
      '<span class="mono">' + esc(a.sourceDomain || '') + '</span>' +
      (a.relevance != null ? '<span class="reason">相关度 ' + Math.round(a.relevance * 100) + '%' + (a.confidence != null ? ' · 置信 ' + Math.round(a.confidence * 100) + '%' : '') + '</span>' : '') +
      (a.reviewFlag ? '<span class="tag">待复核: ' + esc(a.reviewFlag) + '</span>' : '') +
      (a.filteredReason ? '<span class="tag bad">' + esc(a.filteredReason) + '</span>' : '') +
      (a.scoreBreakdown && a.scoreBreakdown.missing && a.scoreBreakdown.missing.length ? '<span class="reason">缺: ' + esc(a.scoreBreakdown.missing.join('、')) + '</span>' : '') +
      (a.sourcePage ? '<a class="mono" href="' + esc(a.sourcePage) + '" target="_blank" rel="noreferrer">来源页</a>' : '') +
      '<span class="row"><button data-fb="1" data-id="' + esc(a.id) + '" title="相关">👍</button><button data-fb="0" data-id="' + esc(a.id) + '" title="不相关">👎</button></span>' +
      '</div></div>'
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
    var b = cfg.browser || {}
    var bs = b.configured || {}
    var bstate = b.state === 'running'
      ? ('运行中 · PID ' + (b.pid || '—') + ' · 页面 ' + (b.activePages || 0) + '/' + (b.maxPages || bs.maxPages || 2))
      : (b.state === 'starting' ? '正在启动' : (b.state === 'closing' ? '正在关闭' : '未运行'))
    var html = '<div class="panel"><h3>浏览器渲染 <small>默认无头运行;只有明确选择显示窗口才会出现浏览器</small></h3>' +
      '<div class="form-grid">' +
      '<div class="field"><label>启用浏览器渲染兜底</label><select id="set-browser-enabled"><option value="1"' + (c.useBrowserFallback !== false ? ' selected' : '') + '>是,内容稀薄时渲染</option><option value="0"' + (c.useBrowserFallback === false ? ' selected' : '') + '>否,只走 HTTP</option></select><small>普通网页优先走 HTTP,只有脚本渲染页面才需要浏览器。</small></div>' +
      '<div class="field"><label>显示浏览器窗口(高级)</label><select id="set-browser-visible"><option value="0"' + (!s.browserVisible ? ' selected' : '') + '>否,无头运行(推荐)</option><option value="1"' + (s.browserVisible ? ' selected' : '') + '>是,显示窗口</option></select><small>仅调试时开启;下次启动浏览器时生效。</small></div>' +
      '<div class="field"><label>最大浏览器页面</label><input id="set-browser-pages" type="number" min="1" max="8" value="' + (s.browserMaxPages || 2) + '"><small>同时打开的页面越多,内存占用越高;普通电脑建议 1–2。</small></div>' +
      '<div class="field"><label>单任务最大渲染次数</label><input id="set-browser-renders" type="number" min="0" max="200" value="' + (c.maxBrowserRenders == null ? 20 : c.maxBrowserRenders) + '"></div>' +
      '<div class="field"><label>页面等待时间(毫秒)</label><input id="set-browser-wait" type="number" min="500" max="20000" value="' + (c.browserWaitMs || 2500) + '"></div>' +
      '<div class="field"><label>浏览器启动超时(毫秒)</label><input id="set-browser-start" type="number" min="5000" max="60000" value="' + (bs.startTimeoutMs || 20000) + '"></div>' +
      '</div><div class="row" style="margin-top:12px"><button class="primary" id="set-browser-save">保存浏览器设置</button><button id="set-browser-close">关闭当前浏览器实例</button><span class="reason" id="set-browser-state">' + esc(bstate) + '</span></div></div>'

    html += '<div class="panel"><h3>搜索源与网络 <small>保存后立即生效</small></h3><div class="form-grid">' +
      '<div class="field"><label>安全模式</label><select id="set-safe"><option value="1"' + (s.safeMode ? ' selected' : '') + '>开(推荐)</option><option value="0"' + (!s.safeMode ? ' selected' : '') + '>关</option></select></div>' +
      '<div class="field"><label>允许受限来源</label><select id="set-restricted"><option value="0"' + (!s.allowRestricted ? ' selected' : '') + '>否(推荐)</option><option value="1"' + (s.allowRestricted ? ' selected' : '') + '>是</option></select></div>' +
      '<div class="field"><label>使用代理</label><select id="set-proxy-use"><option value="0"' + (!s.useProxy ? ' selected' : '') + '>直连</option><option value="1"' + (s.useProxy ? ' selected' : '') + '>使用代理</option></select></div>' +
      '<div class="field"><label>代理地址</label><input id="set-proxy" placeholder="http://127.0.0.1:10901" value="' + esc(s.proxy || '') + '"></div>' +
      '<div class="field wide"><label>启用的图片源</label><input id="set-engines" value="' + esc((s.engines || []).join(', ')) + '"><small>逗号分隔;留空不会自动启用全部来源。</small></div>' +
      '</div><div class="row" style="margin-top:12px"><button class="primary" id="set-search-save">保存搜索设置</button><a href="/search.html?settings=1" class="reason">图库 Key / SearXNG 高级设置 →</a></div></div>'

    html += '<div class="panel"><h3>采集默认值 <small>新建任务时预填</small></h3><dl class="kv">' +
      '<dt>最大深度</dt><dd>' + c.maxDepth + '</dd><dt>最大页面</dt><dd>' + c.maxPages + '</dd>' +
      '<dt>全局并发</dt><dd>' + c.concurrency + '</dd><dt>单域并发</dt><dd>' + c.perDomainConcurrency + '</dd>' +
      '<dt>请求间隔</dt><dd>' + c.minIntervalMs + ' ms</dd><dt>页面超时</dt><dd>' + c.pageTimeoutMs + ' ms</dd>' +
      '<dt>遵守 robots</dt><dd>' + (c.respectRobots ? '是' : '否') + '</dd>' +
      '<dt>数据库</dt><dd class="mono">' + esc(c.dbFile || '') + '</dd>' +
      '<dt>下载目录</dt><dd class="mono">' + esc(c.downloadDir || '') + '</dd>' +
      '</dl></div>'
    html += '<div class="panel"><h3>AI 模型 <small>云端 API / 本地模型;不配置则使用规则解析</small></h3>' +
      '<div id="ai-status" class="reason">加载中…</div><div id="ai-list"></div>' +
      '<div class="ai-form">' +
      '<div class="field"><label>类型</label><select id="ai-kind"><option value="cloud">云端 API</option><option value="local">本地模型服务</option></select></div>' +
      '<div class="field"><label>名称</label><input id="ai-name" placeholder="例如 OpenAI / Ollama"></div>' +
      '<div class="field"><label>Base URL</label><input id="ai-base" placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"></div>' +
      '<div class="field"><label>模型名</label><input id="ai-model" placeholder="gpt-4o-mini / qwen2.5:7b"></div>' +
      '<div class="field"><label>API Key(仅云端)</label><input id="ai-key" type="password" placeholder="本地模型可留空"></div>' +
      '<div class="field"><label>超时(ms)</label><input id="ai-timeout" type="number" value="30000"></div>' +
      '</div>' +
      '<div class="row" style="margin-top:12px"><button class="primary" id="ai-save">添加 Provider</button>' +
      '<span class="reason" id="ai-hint">Key 加密保存在本机,不会回传到页面。</span></div></div>'
    html += '<div class="panel"><h3>健康状态 <small>服务、资源与浏览器</small></h3><div id="health-box">加载中…</div></div>'
    $('#view').innerHTML = html

    async function saveConfig(payload) {
      var res = await fetch('/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })
      var body = await res.json().catch(function () { return null })
      if (!res.ok || !body || body.ok === false) {
        var msg = body && body.error ? body.error.message : ('HTTP ' + res.status)
        throw new Error(msg)
      }
      return body.settings || {}
    }
    function browserStateText(st) {
      if (!st) return '状态未知'
      if (st.state === 'running') return '运行中 · PID ' + (st.pid || '—') + ' · 页面 ' + (st.activePages || 0) + '/' + (st.maxPages || 2)
      if (st.state === 'starting') return '正在启动'
      if (st.state === 'closing') return '正在关闭'
      if (st.state === 'error') return '异常:' + (st.lastError || '未知')
      return '未运行'
    }
    async function refreshBrowserStatus() {
      var el = $('#set-browser-state')
      if (!el) return
      try { var st = await api('/api/system/browser'); el.textContent = browserStateText(st) } catch (e) { el.textContent = '读取失败:' + e.message }
    }
    $('#set-browser-save').onclick = async function () {
      var el = this
      el.disabled = true
      try {
        await saveConfig({
          useBrowserFallback: $('#set-browser-enabled').value === '1',
          browserVisible: $('#set-browser-visible').value === '1',
          browserMaxPages: +$('#set-browser-pages').value,
          maxBrowserRenders: +$('#set-browser-renders').value,
          browserWaitMs: +$('#set-browser-wait').value,
          browserStartTimeoutMs: +$('#set-browser-start').value,
        })
        toast('浏览器设置已保存,新任务生效', 'ok')
        await refreshBrowserStatus()
      } catch (e) { toast('保存失败:' + e.message, 'bad') }
      finally { el.disabled = false }
    }
    $('#set-browser-close').onclick = async function () {
      if (!confirm('关闭 ImageHunter 当前启动的浏览器实例?正在渲染的任务会失败。')) return
      var el = this
      el.disabled = true
      try { var st = await post('/api/system/browser/close'); $('#set-browser-state').textContent = browserStateText(st); toast('浏览器已关闭', 'ok') } catch (e) { toast('关闭失败:' + e.message, 'bad') }
      finally { el.disabled = false }
    }
    $('#set-search-save').onclick = async function () {
      var el = this
      el.disabled = true
      try {
        var engines = $('#set-engines').value.split(/[,，\s]+/).map(function (x) { return x.trim() }).filter(Boolean)
        if (!engines.length) { toast('至少保留一个图片源', 'bad'); el.disabled = false; return }
        await saveConfig({
          safeMode: $('#set-safe').value === '1',
          allowRestricted: $('#set-restricted').value === '1',
          useProxy: $('#set-proxy-use').value === '1',
          proxy: $('#set-proxy').value.trim(),
          engines: engines,
        })
        toast('搜索设置已保存', 'ok')
      } catch (e) { toast('保存失败:' + e.message, 'bad') }
      finally { el.disabled = false }
    }

    var h = await api('/api/system/health')
    var hb = h.browser || {}
    $('#health-box').innerHTML = '<div class="cards">' +
      stat('服务', h.status === 'ok' ? '正常' : (h.status || '未知'), '版本 ' + esc(h.version || '—') + ' · Node ' + esc(h.node || '—')) +
      stat('运行时间', fmtNum(h.uptimeSec) + ' 秒', '内存 ' + fmtNum(h.memoryMB) + ' MB · 实时连接 ' + fmtNum(h.sseClients)) +
      stat('任务', fmtNum(h.runningTasks), '运行中') +
      stat('浏览器', hb.state === 'running' ? '运行中' : (hb.state === 'starting' ? '启动中' : (hb.state === 'error' ? '异常' : '未运行')), '页面 ' + fmtNum(hb.activePages || 0) + '/' + fmtNum(hb.maxPages || 0) + ' · 无头 ' + (hb.visible ? '否' : '是')) +
      '</div><details class="act-details"><summary>技术详情</summary><pre class="mono">' + esc(JSON.stringify(h, null, 2)) + '</pre></details>'
    await renderAIPanel()
  }

  async function renderAIPanel() {
    var box = $('#ai-status')
    if (!box) return
    var st, list
    try {
      st = await api('/api/ai/status')
      list = await api('/api/ai/providers')
    } catch (err) {
      box.textContent = '读取 AI 配置失败:' + err.message
      return
    }
    var s = st.status || {}
    var u = st.usage || {}
    box.innerHTML = (s.configured
      ? '当前模式:<b>' + (s.mode === 'local' ? '本地模型' : '云端 API') + '</b> · 默认 ' + esc((s.defaultProvider && s.defaultProvider.name) || '') + ' · ' + esc((s.defaultProvider && s.defaultProvider.model) || '')
      : '当前<b>未配置 AI</b>,自然语言解析将使用规则模式;爬虫、筛选、下载功能不受影响。') +
      '<br>调用 ' + fmtNum(u.calls) + ' 次 · 失败 ' + fmtNum(u.failedCalls) + ' · Token ' + fmtNum((u.promptTokens || 0) + (u.completionTokens || 0))

    var rows = (list.items || []).map(function (p) {
      var stText = p.lastStatus || (p.enabled ? '未测试' : '已停用')
      var pillCls = /^ok/.test(stText) ? 'ok' : (/^error/.test(stText) ? 'bad' : 'idle')
      return '<div class="ai-row"><b>' + esc(p.name) + (p.isDefault ? ' <span class="pill ok">默认</span>' : '') + '</b>' +
        '<span class="pill ' + pillCls + '">' + esc(stText) + '</span>' +
        '<span class="mono">' + esc(p.kind) + ' · ' + esc(p.model) + ' · ' + esc(p.baseUrl) + (p.hasKey ? ' · 已配置 Key ' + esc(p.keyHint) : '') + '</span>' +
        '<span class="spacer"></span>' +
        '<button data-ai-test="' + esc(p.id) + '">测试连接</button>' +
        (p.isDefault ? '' : '<button data-ai-def="' + esc(p.id) + '">设为默认</button>') +
        '<button class="danger" data-ai-del="' + esc(p.id) + '">删除</button></div>'
    }).join('')
    $('#ai-list').innerHTML = rows || '<div class="reason">还没有 Provider。填入 Base URL 与模型名即可添加;本地模型(如 Ollama)Base URL 通常是 http://127.0.0.1:11434/v1。</div>'

    document.querySelectorAll('[data-ai-test]').forEach(function (el) {
      el.onclick = async function () {
        el.disabled = true; el.textContent = '测试中…'
        try { var r = await post('/api/ai/providers/' + el.getAttribute('data-ai-test') + '/test'); toast(r.ok ? '连接成功' : ('连接失败:' + (r.error || '')), r.ok ? 'ok' : 'bad') } catch (e) { toast('测试失败:' + e.message, 'bad') }
        renderAIPanel()
      }
    })
    document.querySelectorAll('[data-ai-def]').forEach(function (el) {
      el.onclick = async function () { try { await post('/api/ai/providers/' + el.getAttribute('data-ai-def') + '/default'); toast('已设为默认', 'ok') } catch (e) { toast(e.message, 'bad') } renderAIPanel() }
    })
    document.querySelectorAll('[data-ai-del]').forEach(function (el) {
      el.onclick = async function () {
        if (!confirm('删除这个 Provider?')) return
        try { await api('/api/ai/providers/' + el.getAttribute('data-ai-del'), { method: 'DELETE' }); toast('已删除', 'ok') } catch (e) { toast(e.message, 'bad') }
        renderAIPanel()
      }
    })
    var save = $('#ai-save')
    if (save) save.onclick = async function () {
      var payload = {
        kind: $('#ai-kind').value, name: $('#ai-name').value.trim(),
        baseUrl: $('#ai-base').value.trim(), model: $('#ai-model').value.trim(),
        apiKey: $('#ai-key').value, timeoutMs: Number($('#ai-timeout').value) || 30000,
      }
      if (!payload.baseUrl || !payload.model) { toast('Base URL 与模型名必填', 'bad'); return }
      save.disabled = true
      try { await post('/api/ai/providers', payload); toast('已添加,可点“测试连接”验证', 'ok'); $('#ai-key').value = ''; renderAIPanel() } catch (e) { toast('添加失败:' + e.message, 'bad'); save.disabled = false }
    }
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
    var types = [
      'task:created', 'task:started', 'task:stage', 'task:running', 'task:paused', 'task:resumed',
      'task:completed', 'task:failed', 'task:cancelled', 'task:cancelling', 'task:deleted',
      'task:interrupted', 'task:restarted', 'task:retrying', 'task:downloading', 'task:download-summary',
      'nl:task-created', 'nl:intent', 'nl:fallback',
      'ai:intent', 'ai:started', 'ai:run', 'ai:skipped', 'ai:request', 'ai:response', 'ai:action',
      'ai:decision', 'ai:search', 'ai:inspect', 'ai:inspect:start', 'ai:tool', 'ai:finish',
      'ai:error', 'ai:budget', 'ai:rerank', 'ai:tested', 'ai:coverage',
      'search:start', 'search:end', 'search:error',
      'source:discovered', 'source:candidate',
      'crawl:page-fetched', 'crawl:page-failed', 'crawl:page-discovered', 'crawl:page-skipped',
      'crawl:done', 'crawl:domain-dropped',
      'image:discovered', 'image:filtered', 'image:review', 'image:downloaded', 'image:duplicate', 'image:download-failed',
      'crawler:stats',
    ]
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
  var traceTimer = null
  var diagTimer = null
  async function refreshDiagnostics() {
    if (!ACT.taskId) return
    try {
      var d = await api('/api/nl/tasks/' + ACT.taskId + '/diagnostics')
      var box = $('#diag-box')
      if (box) box.innerHTML = renderDiagnostics(d)
    } catch (e) { /* 活动区已显示错误,诊断刷新失败不打断页面 */ }
  }
  function onEvent(type, data) {
    // crawler:stats 是高频心跳,不进入活动列表,也不重置"最后活动"时间,避免掩盖真实停滞
    if (type === 'crawler:stats') return
    // 当前任务详情:增量更新活动流,绝不整页重绘
    if (data && data.taskId && ACT.taskId && String(data.taskId) === String(ACT.taskId)) {
      ingestActivity(type, data)
      if (['ai:response', 'ai:finish', 'ai:error', 'ai:rerank', 'task:stage', 'source:candidate'].indexOf(type) >= 0) {
        clearTimeout(traceTimer)
        traceTimer = setTimeout(function () { loadTrace() }, 900)
      }
      if (['ai:coverage', 'ai:finish', 'task:completed', 'task:download-summary'].indexOf(type) >= 0) {
        clearTimeout(diagTimer)
        diagTimer = setTimeout(refreshDiagnostics, 1200)
      }
      return
    }
    if (type.indexOf('task:') === 0) {
      clearTimeout(rerenderTimer)
      rerenderTimer = setTimeout(function () {
        if (state.page === 'dashboard' || state.page === 'tasks') render()
      }, 500)
      return
    }
    if (type === 'image:downloaded' || type === 'image:duplicate' || type === 'image:filtered') {
      // 图片库不自动重建,避免滚动位置丢失;用户手动刷新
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

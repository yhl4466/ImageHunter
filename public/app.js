(function () {
  var $ = function (s) { return document.querySelector(s) }
  var state = { q: '', items: [], selected: new Set(), settings: null, engines: [], es: null, searching: false, _initialAllow: false }

  function api(path, opts) {
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) {
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status))
        return j
      })
    })
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  function toast(msg, kind, actionLabel, actionFn) {
    var box = document.createElement('div')
    box.className = 'toast ' + (kind || '')
    box.innerHTML = '<div>' + esc(msg) + '</div>'
    if (actionLabel) {
      var btn = document.createElement('button')
      btn.className = 'link'
      btn.style.marginTop = '6px'
      btn.textContent = actionLabel
      btn.onclick = actionFn
      box.appendChild(btn)
    }
    $('#toasts').appendChild(box)
    setTimeout(function () { box.remove() }, actionLabel ? 12000 : 4200)
  }

  function tierClass(t) {
    if (t === 'pd') return 'pd'
    if (t === 'cc') return 'cc'
    if (t === 'restricted') return 'restricted'
    return 'unknown'
  }

  /* ---------- 顶部策略条 ---------- */
  function renderPolicy() {
    var bar = $('#policyBar'), text = $('#policyText')
    if (!state.settings) return
    var proxyHint = state.settings.useProxy ? ' · 代理 ' + esc(state.settings.proxy) : ' · 未开代理'
    if (state.settings.allowRestricted) {
      bar.className = 'policy danger'
      text.innerHTML = '全部模式:会抓取<strong>授权未知 / 版权受限</strong>的图片 —— 仅供个人研究,使用后果自负' + proxyHint
    } else if (state.settings.safeMode) {
      bar.className = 'policy'
      text.innerHTML = '安全模式:只抓取并展示<strong>可公开使用</strong>的图片(公有领域 / CC / 免费共享)' + proxyHint
    } else {
      bar.className = 'policy'
      text.innerHTML = '自定义模式:可公开使用 + <strong>授权未知</strong>(不含明确受限的版权图)' + proxyHint
    }
  }

  /* ---------- 引擎条 ---------- */
  var engineState = {}

  function renderEngineBar() {
    var bar = $('#engineBar')
    if (!state.engines.length) { bar.innerHTML = ''; return }
    var html = ''
    for (var i = 0; i < state.engines.length; i++) {
      var e = state.engines[i]
      var on = state.settings && state.settings.engines.indexOf(e.id) >= 0
      var st = engineState[e.id]
      var cls = 'chip'
      var tail = ''
      if (st) {
        if (st.ok) { cls += ' on'; tail = ' · ' + st.count + ' 张 · ' + st.ms + 'ms' }
        else { cls += ' bad'; tail = ' · ' + esc(st.error || '失败') }
      } else if (!on) { tail = ' · 未启用' }
      else if (e.needsProxy && state.settings && !state.settings.useProxy) { tail = ' · 需要代理' }
      else if (state.settings && state.settings.safeMode && !state.settings.allowRestricted && !e.licenseAware) { tail = ' · 安全模式跳过' }
      html += '<span class="' + cls + '" title="' + esc(e.note) + '"><b>' + esc(e.name) + '</b>' + tail + '</span>'
    }
    bar.innerHTML = html
  }

  /* ---------- 卡片 ---------- */
  function cardHtml(it) {
    var lic = it.license || { label: '未标注', tier: 'unknown' }
    var size = it.width && it.height ? (it.width + '×' + it.height) : ''
    var sel = state.selected.has(it.id) ? ' sel' : ''
    var badge = '<span class="badge ' + tierClass(lic.tier) + '" title="' + esc(lic.note || lic.label) + '">' + esc(lic.label) + '</span>'
    var eng = '<span class="badge">' + esc(it.engine) + '</span>'
    if (it.lowRelevance) eng += '<span class="badge unknown" title="关键词没有全部命中,可能是模糊匹配">低相关</span>'
    var page = it.page ? '<a href="' + esc(it.page) + '" target="_blank" rel="noreferrer">来源页</a>' : '<span>无来源页</span>'
    return '<article class="card new' + sel + '" data-id="' + it.id + '">' +
      '<label class="pick"><input type="checkbox" data-check="' + it.id + '"' + (state.selected.has(it.id) ? ' checked' : '') + '></label>' +
      '<div class="thumb"><img loading="lazy" src="' + esc(it.thumbUrl) + '" data-orig="' + esc(it.rawThumb || it.url) + '" alt=""></div>' +
      '<div class="meta">' +
        '<div class="badges">' + badge + eng + '</div>' +
        '<p class="title">' + esc(it.title || '未命名') + '</p>' +
        '<div class="row"><span>' + size + '</span>' + page +
          '<button class="dl" data-dl="' + it.id + '">下载</button>' +
        '</div>' +
      '</div>' +
    '</article>'
  }

  function appendItems(items) {
    if (!items || !items.length) return
    var grid = $('#grid')
    for (var i = 0; i < items.length; i++) state.items.push(items[i])
    var html = ''
    for (var j = 0; j < items.length; j++) html += cardHtml(items[j])
    grid.insertAdjacentHTML('beforeend', html)
    $('#empty').hidden = true
    $('#status').textContent = '已加载 ' + state.items.length + ' 张…'
  }

  function syncSel() {
    var n = state.selected.size
    $('#selbar').hidden = n === 0
    $('#selcount').textContent = '已选 ' + n + ' 张'
    var cards = document.querySelectorAll('.card')
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute('data-id')
      cards[i].classList.toggle('sel', state.selected.has(id))
      var cb = cards[i].querySelector('input[type=checkbox]')
      if (cb) cb.checked = state.selected.has(id)
    }
  }

  /* ---------- 搜索(SSE 流式) ---------- */
  function setProgress(pct) {
    $('#progress').hidden = pct <= 0 || pct >= 100
    $('#bar').style.width = Math.max(0, Math.min(100, pct)) + '%'
  }

  function stopStream() {
    if (state.es) { state.es.close(); state.es = null }
  }

  function search() {
    var q = $('#q').value.trim()
    if (!q || state.searching) return
    state.q = q
    state.items = []
    state.selected.clear()
    engineState = {}
    stopStream()
    $('#grid').innerHTML = ''
    $('#empty').hidden = true
    $('#kw').innerHTML = ''
    $('#selbar').hidden = true
    $('#status').textContent = '正在搜索「' + q + '」…'
    setProgress(3)
    state.searching = true
    $('#go').disabled = true
    renderEngineBar()

    var limit = (state.settings && state.settings.perEngine) || 30
    var url = '/api/search/stream?q=' + encodeURIComponent(q) + '&limit=' + limit
    var es = new EventSource(url)
    state.es = es
    var totalEngines = 1, doneEngines = 0

    es.onmessage = function (ev) {
      var m
      try { m = JSON.parse(ev.data) } catch (e) { return }
      if (m.type === 'start') {
        totalEngines = m.total || 1
        var kw = ''
        for (var i = 0; i < (m.keywords || []).length; i++) kw += '<span>' + esc(m.keywords[i]) + '</span>'
        $('#kw').innerHTML = kw
        engineState = {}
        renderEngineBar()
      } else if (m.type === 'engine') {
        doneEngines = m.done || doneEngines + 1
        engineState[m.id] = { ok: m.ok, count: m.raw || 0, ms: m.ms, error: m.error }
        renderEngineBar()
        setProgress(5 + Math.round(85 * doneEngines / Math.max(1, totalEngines)))
        if (!m.ok) toast('来源 ' + m.id + ' 失败:' + (m.error || ''), 'bad')
      } else if (m.type === 'items') {
        appendItems(m.items)
      } else if (m.type === 'done') {
        finish(m)
      }
    }
    es.onerror = function () {
      stopStream()
      fallbackSearch(q, limit)
    }
  }

  function finish(m) {
    stopStream()
    state.searching = false
    $('#go').disabled = false
    setProgress(100)
    setTimeout(function () { setProgress(0) }, 600)
    var msg = '「' + state.q + '」共 ' + state.items.length + ' 张 · 用时 ' + m.took + 'ms'
    if (m.filtered) msg += ' · 已按授权策略过滤 ' + m.filtered + ' 张'
    if (!state.items.length) {
      $('#status').textContent = msg
      $('#empty').hidden = false
      $('#empty').innerHTML = '没有符合当前授权策略的图片。<br>试试减少关键词、切换匹配模式,或在设置里放开授权范围。'
    } else {
      $('#status').textContent = msg
    }
    syncSel()
  }

  function fallbackSearch(q, limit) {
    api('/api/search?q=' + encodeURIComponent(q) + '&limit=' + limit).then(function (j) {
      appendItems(j.items || [])
      var done = { took: j.took, filtered: j.filtered }
      engineState = {}
      ;(j.engines || []).forEach(function (e) { engineState[e.id] = { ok: e.ok, count: e.count, ms: e.ms, error: e.error } })
      renderEngineBar()
      finish(done)
    }).catch(function (e) {
      state.searching = false
      $('#go').disabled = false
      setProgress(0)
      $('#status').textContent = '搜索失败:' + e.message
      toast('搜索失败:' + e.message, 'bad')
    })
  }

  /* ---------- 下载 ---------- */
  function download(items) {
    if (!items.length) return
    toast('开始下载 ' + items.length + ' 张…')
    api('/api/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: state.q, items: items })
    }).then(function (j) {
      var ok = (j.saved || []).length
      var bad = (j.failed || []).length
      toast('已保存 ' + ok + ' 张到 ' + j.dir + (bad ? '(' + bad + ' 张失败)' : ''), ok ? 'ok' : 'bad', '打开文件夹', function () {
        api('/api/reveal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: j.dir }) })
      })
    }).catch(function (e) { toast('下载失败:' + e.message, 'bad') })
  }

  function itemById(id) {
    for (var i = 0; i < state.items.length; i++) if (state.items[i].id === id) return state.items[i]
    return null
  }

  /* ---------- 设置 ---------- */
  function openSettings() { $('#drawer').hidden = false; $('#mask').hidden = false; fillSettings() }
  function closeSettings() { $('#drawer').hidden = true; $('#mask').hidden = true }

  function fillSettings() {
    var s = state.settings
    if (!s) return
    $('#safeMode').checked = !!s.safeMode
    $('#allowRestricted').checked = !!s.allowRestricted
    $('#matchMode').value = s.matchMode || 'any'
    $('#useProxy').checked = !!s.useProxy
    $('#proxy').value = s.proxy || ''
    $('#searx').value = s.searx || ''
    $('#keyUnsplash').value = (s.keys && s.keys.unsplash) || ''
    $('#keyPexels').value = (s.keys && s.keys.pexels) || ''
    $('#keyPixabay').value = (s.keys && s.keys.pixabay) || ''
    $('#keyFlickr').value = (s.keys && s.keys.flickr) || ''
    $('#perEngine').value = s.perEngine
    $('#concurrency').value = s.concurrency
    $('#downloadDir').value = s.downloadDir
    $('#warn').hidden = !s.allowRestricted
    state._initialAllow = !!s.allowRestricted
    $('#ack').checked = false
    var html = ''
    for (var i = 0; i < state.engines.length; i++) {
      var e = state.engines[i]
      var on = s.engines.indexOf(e.id) >= 0
      html += '<label><input type="checkbox" data-eng="' + e.id + '"' + (on ? ' checked' : '') + '>' +
        '<span>' + esc(e.name) + ' ' +
        (e.licenseAware ? '<span class="badge cc">授权明确</span>' : '<span class="badge unknown">授权未知</span>') +
        (e.needsProxy ? ' <span class="badge">需代理</span>' : '') +
        '<small>' + esc(e.group) + ' · ' + esc(e.note) + '</small></span></label>'
    }
    $('#engineList').innerHTML = html
  }

  function saveSettings() {
    var allow = $('#allowRestricted').checked
    if (allow && !state._initialAllow && !$('#ack').checked) {
      toast('开启「允许抓取非公开使用图片」需要先勾选责任确认', 'bad')
      return
    }
    var engs = []
    var boxes = document.querySelectorAll('[data-eng]')
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) engs.push(boxes[i].getAttribute('data-eng'))
    if (!engs.length) { toast('至少保留一个图片来源', 'bad'); return }
    var payload = {
      safeMode: $('#safeMode').checked,
      allowRestricted: allow,
      matchMode: $('#matchMode').value,
      useProxy: $('#useProxy').checked,
      proxy: $('#proxy').value.trim() || 'http://127.0.0.1:10901',
      searx: $('#searx').value.trim(),
      perEngine: Number($('#perEngine').value) || 30,
      concurrency: Number($('#concurrency').value) || 4,
      downloadDir: $('#downloadDir').value.trim() || 'downloads',
      keys: { unsplash: $('#keyUnsplash').value.trim(), pexels: $('#keyPexels').value.trim(), pixabay: $('#keyPixabay').value.trim(), flickr: $('#keyFlickr').value.trim() },
      engines: engs
    }
    if (allow) payload.safeMode = false
    api('/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (j) {
        state.settings = j.settings
        renderPolicy(); renderEngineBar(); closeSettings(); toast('设置已保存', 'ok')
        if (state.q) search()
      })
      .catch(function (e) { toast('保存失败:' + e.message, 'bad') })
  }

  /* ---------- 事件 ---------- */
  function bind() {
    $('#searchForm').addEventListener('submit', function (e) { e.preventDefault(); search() })
    $('#openSettings').addEventListener('click', openSettings)
    $('#policyFix').addEventListener('click', openSettings)
    $('#closeSettings').addEventListener('click', closeSettings)
    $('#mask').addEventListener('click', closeSettings)
    $('#cancel').addEventListener('click', closeSettings)
    $('#save').addEventListener('click', saveSettings)
    $('#allowRestricted').addEventListener('change', function () {
      $('#warn').hidden = !this.checked
      if (this.checked) $('#safeMode').checked = false
    })
    $('#safeMode').addEventListener('change', function () {
      if (this.checked) { $('#allowRestricted').checked = false; $('#warn').hidden = true }
    })

    $('#grid').addEventListener('error', function (e) {
      var img = e.target
      if (!img || img.tagName !== 'IMG') return
      var box = img.parentNode
      if (!img.getAttribute('data-tried')) {
        img.setAttribute('data-tried', '1')
        var orig = img.getAttribute('data-orig')
        if (orig) { img.src = orig; return }
      }
      if (box) box.innerHTML = '<div class="fail">缩略图加载失败<br>可点来源页查看</div>'
    }, true)

    $('#grid').addEventListener('click', function (e) {
      var t = e.target
      if (t && t.classList && t.classList.contains('dl')) {
        var it = itemById(t.getAttribute('data-dl'))
        if (it) download([it])
      }
    })
    $('#grid').addEventListener('change', function (e) {
      var id = e.target && e.target.getAttribute && e.target.getAttribute('data-check')
      if (!id) return
      if (e.target.checked) state.selected.add(id); else state.selected.delete(id)
      syncSel()
    })

    $('#selAll').addEventListener('click', function () {
      for (var i = 0; i < state.items.length; i++) state.selected.add(state.items[i].id)
      syncSel()
    })
    $('#selNone').addEventListener('click', function () { state.selected.clear(); syncSel() })
    $('#dlSel').addEventListener('click', function () {
      download(state.items.filter(function (it) { return state.selected.has(it.id) }))
    })
  }

  function boot() {
    bind()
    api('/api/config').then(function (j) {
      state.settings = j.settings
      state.engines = j.engines
      renderPolicy()
      renderEngineBar()
      $('#status').textContent = '输入关键词开始搜索'
      var params = new URLSearchParams(location.search)
      if (params.get('settings')) openSettings()
      var preset = params.get('q')
      if (preset) { $('#q').value = preset; search() }
    }).catch(function (e) { toast('初始化失败:' + e.message, 'bad') })
  }

  boot()
})()

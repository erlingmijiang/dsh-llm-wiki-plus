// dsh-llm-wiki-plus — 浏览器半区（v2）
// 多页签 + 独立搜索页 + 批量摄入队列 + 交互图谱 + 本体工程。
(function (root) {
  if (!root || !root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== 'function') return
  root.__ModuleLoader__.load({
    id: 'dsh-llm-wiki-plus',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useMemo = React.useMemo
      var useCallback = React.useCallback
      var useRef = React.useRef

      var API = '/__dsh-llm-wiki/api-v1'
      var FONT = '400 14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif'
      var MUTED = 'var(--dsh-muted, #6b7280)'
      var BORDER = 'var(--dsh-border, #e5e7eb)'
      var CARD = 'var(--dsh-card, #ffffff)'
      var ACCENT = '#4a90d9'

      function api(action, payload) {
        return fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: action, payload: payload || {} }),
        }).then(function (r) { return r.json() })
      }

      // ── 通用小件 ──────────────────────────────────────────────
      function btn(kind, disabled) {
        var secondary = kind === 'secondary'
        return {
          padding: '7px 14px', borderRadius: 7, fontSize: 13, cursor: disabled ? 'not-allowed' : 'pointer',
          border: '1px solid ' + (secondary ? BORDER : ACCENT),
          background: secondary ? 'transparent' : ACCENT,
          color: secondary ? 'inherit' : '#fff',
          opacity: disabled ? 0.5 : 1,
          whiteSpace: 'nowrap',
        }
      }
      function card(extra) {
        return Object.assign({ background: CARD, border: '1px solid ' + BORDER, borderRadius: 10, padding: 14 }, extra || {})
      }
      function stat(label, value, tone) {
        return h('div', { style: card({ minWidth: 120, flex: '1 1 120px' }) }, [
          h('div', { key: 'l', style: { fontSize: 12, color: MUTED } }, label),
          h('div', { key: 'v', style: { fontSize: 24, fontWeight: 650, marginTop: 4, color: tone || 'inherit' } }, String(value)),
        ])
      }
      function badge(text, color) {
        return h('span', {
          style: { fontSize: 11, padding: '2px 7px', borderRadius: 5, background: color, color: '#fff', display: 'inline-block' },
        }, text)
      }
      function typeColor(t) {
        return ({ Library: '#4a90d9', Concept: '#059669', Theory: '#7c3aed', Paper: '#d97706', Artifact: '#6b7280', Model: '#dc2626', Organization: '#0891b2' })[t] || '#94a3b8'
      }
      function severityLabel(s) {
        if (s >= 100) return ['约束', '#dc2626']
        if (s >= 80) return ['冲突', '#d97706']
        if (s >= 60) return ['重复', '#7c3aed']
        if (s >= 40) return ['缺口', '#059669']
        return ['建议', '#6b7280']
      }
      function highlight(text, q) {
        if (!q || !text) return text
        var i = String(text).toLowerCase().indexOf(String(q).toLowerCase())
        if (i < 0) return text
        return h('span', null, [
          h('span', { key: 'a' }, String(text).slice(0, i)),
          h('mark', { key: 'm', style: { background: '#fff2a8', color: 'inherit', padding: '0 2px', borderRadius: 2 } }, String(text).slice(i, i + q.length)),
          h('span', { key: 'b' }, String(text).slice(i + q.length)),
        ])
      }

      // ── 搜索页（可独立成为顶部页签）──────────────────────────
      function SearchView(props) {
        var _v = useState(props.vault || ''), vault = _v[0], setVault = _v[1]
        var _q = useState(''), q = _q[0], setQ = _q[1]
        var _r = useState(null), result = _r[0], setResult = _r[1]
        var _l = useState(false), loading = _l[0], setLoading = _l[1]
        var _f = useState(''), filter = _f[0], setFilter = _f[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var _mode = useState((props.settings && props.settings.searchOpenMode) || 'preview'), openMode = _mode[0], setOpenMode = _mode[1]
        var _pv = useState(null), preview = _pv[0], setPreview = _pv[1]
        var _msg = useState(''), openMsg = _msg[0], setOpenMsg = _msg[1]

        useEffect(function () {
          if (vault) return
          api('getConfig').then(function (r) {
            if (!r.ok) return
            setVault(r.result.activeVault || '')
            setOpenMode((r.result.settings && r.result.settings.searchOpenMode) || 'preview')
          })
        }, [])
        useEffect(function () {
          if (props.settings && props.settings.searchOpenMode) setOpenMode(props.settings.searchOpenMode)
        }, [props.settings])
        useEffect(function () {
          if (!preview) return
          var onKey = function (e) { if (e.key === 'Escape') setPreview(null) }
          window.addEventListener('keydown', onKey)
          return function () { window.removeEventListener('keydown', onKey) }
        }, [preview])

        var openHit = function (hit) {
          if (!hit.ref || !hit.ref.path) { setOpenMsg('该条没有对应页面路径'); return }
          setOpenMsg('')
          api('openPage', { path: hit.ref.path, mode: openMode }).then(function (r) {
            if (!r.ok) { setOpenMsg(r.error || '打开失败'); return }
            if (r.result.mode === 'preview') setPreview(r.result)
            else if (r.result.mode === 'external') setOpenMsg('已用系统默认应用打开：' + hit.ref.path)
            else setOpenMsg('当前设置为不打开页面')
          })
        }

        var run = useCallback(function () {
          if (!q.trim()) return
          setLoading(true); setErr('')
          api('search', { query: q, limit: 40 }).then(function (r) {
            setLoading(false)
            if (!r.ok) { setErr(r.error || '搜索失败'); return }
            setResult(r.result)
          }).catch(function (e) { setErr(String(e)); setLoading(false) })
        }, [q])

        var hits = result ? result.hits.filter(function (x) { return !filter || x.kind === filter }) : []
        var facets = result ? result.facets : { claim: 0, entity: 0, page: 0 }
        var active = !!result || loading
        var modeSelect = h('select', {
          key: 'mode', value: openMode,
          onChange: function (e) {
            setOpenMode(e.target.value)
            api('saveSettings', { settings: { searchOpenMode: e.target.value } })
          },
          title: '点击检索结果的打开方式',
          style: { padding: '8px 10px', borderRadius: 8, border: '1px solid ' + BORDER, background: CARD, fontSize: 12 },
        }, [
          h('option', { key: 'p', value: 'preview' }, '点击：右侧预览'),
          h('option', { key: 'e', value: 'external' }, '点击：默认应用'),
          h('option', { key: 'n', value: 'none' }, '点击：不打开'),
        ])
        var searchBar = function (big, withMode) {
          return h('div', { key: 'bar', style: { display: 'flex', gap: 8, width: '100%' } }, [
            h('input', {
              key: 'i', value: q,
              onChange: function (e) { setQ(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') run() },
              'aria-label': '搜索断言、实体、页面',
              style: { flex: 1, padding: big ? '14px 18px' : '11px 14px', fontSize: big ? 17 : 15, borderRadius: big ? 12 : 9, border: '2px solid ' + (loading ? ACCENT : BORDER), outline: 'none', background: CARD },
            }),
            h('button', { key: 'b', onClick: run, disabled: loading, style: btn('primary', loading) }, loading ? '搜索中…' : '搜索'),
            withMode === false ? null : modeSelect,
          ])
        }
        return h('div', { style: { maxWidth: 980, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 } }, [
          active ? h('div', { key: 'head', style: { display: 'flex', alignItems: 'baseline', gap: 10 } }, [
            h('h2', { key: 't', style: { margin: 0, fontSize: 21 } }, '快速检索'),
            h('span', { key: 's', style: { fontSize: 12, color: MUTED } }, vault ? ('库：' + vault) : '未指定库'),
          ]) : null,
          active ? searchBar(false) : h('div', { key: 'hero', style: { display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '62vh' } },
            h('div', { style: { width: '100%', maxWidth: 620, display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'center' } }, [
              h('div', { key: 't', style: { textAlign: 'center', fontSize: 24, fontWeight: 650 } }, '快速检索'),
              searchBar(true, false),
              h('div', { key: 'm', style: { display: 'flex', justifyContent: 'center' } }, modeSelect),
            ])),
          err ? h('div', { key: 'err', style: { color: '#b91c1c', fontSize: 13 } }, err) : null,
          result ? h('div', { key: 'facets', style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } }, [
            chip('全部 ' + result.total, filter === '', function () { setFilter('') }),
            chip('页面 ' + (facets.page || 0), filter === 'page', function () { setFilter('page') }),
            chip('断言 ' + (facets.claim || 0), filter === 'claim', function () { setFilter('claim') }),
            chip('实体 ' + (facets.entity || 0), filter === 'entity', function () { setFilter('entity') }),
          ]) : null,
          result ? h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            hits.length === 0
              ? [h('div', { key: 'empty', style: { textAlign: 'center', padding: 40, color: MUTED } }, '没有命中')]
              : hits.map(function (hit, i) {
                  return h('div', {
                    key: i,
                    onClick: function () { openHit(hit) },
                    style: card({
                      borderLeft: '3px solid ' + (hit.kind === 'claim' ? '#7c3aed' : hit.kind === 'entity' ? '#059669' : ACCENT),
                      cursor: hit.ref && hit.ref.path ? 'pointer' : 'default',
                    }),
                  }, [
                    h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } }, [
                      h('span', { key: 't', style: { fontSize: 15, fontWeight: 600 } }, highlight(hit.title, q)),
                      badge(hit.kind === 'claim' ? '断言' : hit.kind === 'entity' ? '实体' : '页面', typeColor(hit.kind === 'page' ? 'Library' : hit.kind === 'claim' ? 'Theory' : 'Concept')),
                      h('span', { key: 's', style: { marginLeft: 'auto', fontSize: 11, color: MUTED } }, 'score ' + hit.score),
                    ]),
                    hit.meta && hit.kind === 'entity' ? h('div', { key: 'm', style: { fontSize: 12, color: MUTED, marginBottom: 4 } },
                      [hit.meta.type ? '类型 ' + hit.meta.type : '', hit.meta.related ? hit.meta.related + ' 条相关断言' : '', (hit.meta.aliases || []).length ? '别名 ' + hit.meta.aliases.join('、') : ''].filter(Boolean).join(' · ')) : null,
                    hit.meta && hit.kind === 'claim' ? h('div', { key: 'm', style: { fontSize: 13.5, marginBottom: 4, fontWeight: 500 } },
                      highlight(hit.meta.subject + ' ' + hit.meta.predicate + ' ' + hit.meta.object, q)) : null,
                    hit.meta && hit.kind === 'claim' ? h('div', { key: 'ms', style: { fontSize: 11.5, color: MUTED, marginBottom: 4 } },
                      [hit.meta.status, hit.meta.conf != null ? '置信 ' + hit.meta.conf : '', hit.meta.evidence ? '证据 ' + hit.meta.evidence : ''].filter(Boolean).join(' · ')) : null,
                    hit.snippet && hit.kind !== 'claim' ? h('div', { key: 'sn', style: { fontSize: 13, color: 'var(--dsh-secondary, #374151)', lineHeight: 1.6 } }, highlight(hit.snippet, q)) : null,
                    hit.ref && hit.ref.path ? h('div', { key: 'p', style: { fontSize: 11, color: MUTED, fontFamily: 'monospace', marginTop: 6, opacity: .7 } }, hit.ref.path) : null,
                  ])
                })
          ) : null,
          openMsg ? h('div', { key: 'om', style: { fontSize: 12, color: '#2563eb' } }, openMsg) : null,
          preview ? h('div', {
            key: 'previewmask',
            role: 'presentation',
            onClick: function () { setPreview(null) },
            style: { position: 'fixed', inset: 0, background: 'rgba(15,23,42,.28)', zIndex: 100000 },
          },
            h('div', {
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '页面预览',
              onClick: function (e) { e.stopPropagation() },
              style: {
                position: 'absolute', top: 44, right: 0, bottom: 0, width: 'min(580px, 94vw)',
                background: CARD, borderLeft: '1px solid ' + BORDER, boxShadow: '-12px 0 40px rgba(0,0,0,.16)',
                display: 'flex', flexDirection: 'column', font: FONT,
              },
            }, [
              h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderBottom: '1px solid ' + BORDER, background: CARD } }, [
                h('strong', { key: 't', style: { fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 } }, preview.path),
                h('button', {
                  key: 'x',
                  onClick: function () { setPreview(null) },
                  title: '关闭预览（Esc）',
                  'aria-label': '关闭预览',
                  style: {
                    flex: '0 0 auto', width: 76, height: 30, borderRadius: 7, border: '1px solid ' + BORDER,
                    background: '#f1f5f9', color: '#111827', cursor: 'pointer', fontSize: 13,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4,
                  },
                }, '✕ 关闭'),
              ]),
              h('div', { key: 'hint', style: { padding: '6px 14px', fontSize: 11, color: MUTED, borderBottom: '1px solid ' + BORDER } }, '点击遮罩或按 Esc 也可关闭'),
              h('pre', { key: 'c', style: { flex: 1, overflow: 'auto', margin: 0, padding: 16, fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace,Consolas,monospace', background: CARD } }, preview.content),
            ])
          ) : null,
        ])

        function chip(text, active, onClick) {
          return h('button', {
            key: text, onClick: onClick,
            style: {
              padding: '5px 11px', borderRadius: 999, fontSize: 12, cursor: 'pointer',
              border: '1px solid ' + (active ? ACCENT : BORDER),
              background: active ? '#eaf3fd' : 'transparent', color: 'inherit',
            },
          }, text)
        }
      }

      // ── 摄入页 ───────────────────────────────────────────────
      function IngestView(props) {
        var _s = useState([]), sources = _s[0], setSources = _s[1]
        var _n = useState([]), needsProcessing = _n[0], setNeedsProcessing = _n[1]
        var _rf = useState([]), rootFiles = _rf[0], setRootFiles = _rf[1]
        var _um = useState([]), unmatched = _um[0], setUnmatched = _um[1]
        var _sel = useState({}), selected = _sel[0], setSelected = _sel[1]
        var _j = useState([]), jobs = _j[0], setJobs = _j[1]
        var _m = useState([]), models = _m[0], setModels = _m[1]
        var _sm = useState(''), model = _sm[0], setModel = _sm[1]
        var _l = useState(false), loading = _l[0], setLoading = _l[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var _ptr = useState(''), ptr = _ptr[0], setPtr = _ptr[1]

        var loadSources = useCallback(function () {
          setLoading(true)
          api('listSources').then(function (r) {
            setLoading(false)
            if (!r.ok) { setErr(r.error || '源扫描失败'); return }
            setSources(r.result.sources || [])
            setNeedsProcessing(r.result.needsProcessing || [])
            setRootFiles(r.result.rootFiles || [])
            setUnmatched(r.result.unmatched || [])
          }).catch(function (e) { setErr(String(e)); setLoading(false) })
        }, [])
        var loadJobs = useCallback(function () {
          api('listIngestJobs').then(function (r) { if (r.ok) setJobs(r.result.jobs || []) })
        }, [])
        useEffect(function () {
          loadSources(); loadJobs()
          api('listModels').then(function (r) { if (r.ok) setModels(r.result.models || []) })
          var t = setInterval(loadJobs, 1500)
          return function () { clearInterval(t) }
        }, [])

        var toggle = function (p) {
          setSelected(function (cur) { var n = Object.assign({}, cur); if (n[p]) delete n[p]; else n[p] = true; return n })
        }
        var all = sources.length > 0 && sources.every(function (s) { return selected[s.path] })
        var chosen = Object.keys(selected)
        var start = function () {
          if (!chosen.length) { setErr('先勾选至少一个源文件'); return }
          if (!model) { setErr('请选择本次摄入使用的模型'); return }
          if (chosen.length > 20 && !window.confirm('本次选择了 ' + chosen.length + ' 个文件，超过默认单批 20 个。确认全部摄入？')) return
          setErr('')
          var parts = model ? model.split('::') : []
          api('startIngestBatch', {
            sources: chosen,
            provider: parts[0] || undefined,
            model: parts[1] || undefined,
            all: chosen.length > 20 || undefined,
          }).then(function (r) {
            if (!r.ok) { setErr(r.error || '启动失败'); return }
            setSelected({}); loadJobs()
          })
        }
        function jobPercent(job) {
          var sum = 0
          for (var i = 0; i < job.items.length; i++) {
            var it = job.items[i]
            sum += it.status === 'done' || it.status === 'skipped' ? 100 : (it.percent || 0)
          }
          return Math.round(sum / Math.max(job.items.length, 1))
        }
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } }, [
          h('div', { key: 'guide', style: card({ background: 'linear-gradient(135deg,#f5f8ff,#fbf7ff)' }) }, [
            h('strong', { key: 't' }, '三步开始摄入'),
            h('div', { key: 'p', style: { color: MUTED, fontSize: 12.5, marginTop: 4 } }, '① 勾选文本笔记或材料  ② 选择模型  ③ 点击“开始批量摄入”。有效 notes 直接读取，不会复制成第二份 sources。'),
            rootFiles.length ? h('div', { key: 'root', style: { color: '#b54708', fontSize: 12.5, marginTop: 6 } }, '根目录有 ' + rootFiles.length + ' 个草稿被排除；请先把正式笔记移动到【主题】等分类目录。') : null,
            unmatched.length ? h('div', { key: 'unmatched', style: { color: '#b54708', fontSize: 12.5, marginTop: 6 } }, unmatched.length + ' 个未分类目录已排除；如需摄入，请先添加【、=、(、。前缀。') : null,
          ]),
          h('div', { key: 'top', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
            h('button', { key: 'scan', onClick: loadSources, disabled: loading, style: btn('secondary', loading) }, loading ? '扫描中…' : '扫描可摄入文件'),
            h('span', { key: 'n', style: { fontSize: 12, color: MUTED } }, sources.length + ' 个源 · 已选 ' + chosen.length),
            h('span', { key: 'sp', style: { flex: 1 } }),
            h('select', { key: 'model', value: model, onChange: function (e) { setModel(e.target.value) }, style: { padding: '6px 10px', borderRadius: 7, border: '1px solid ' + BORDER } }, [
              h('option', { key: '', value: '' }, '请选择本次摄入模型'),
              models.map(function (m, i) { return h('option', { key: i, value: m.provider + '::' + m.model }, m.providerName + ' / ' + m.name) }),
            ]),
            h('button', { key: 'go', onClick: start, disabled: !chosen.length, style: btn('primary', !chosen.length) }, '开始批量摄入'),
          ]),
          h('div', { key: 'filter', style: { display: 'flex', gap: 8 } }, [
            h('input', { key: 'f', value: ptr, onChange: function (e) { setPtr(e.target.value) }, placeholder: '过滤源路径…', style: { flex: 1, padding: '7px 10px', borderRadius: 7, border: '1px solid ' + BORDER } }),
            h('button', { key: 'all', onClick: function () {
              if (all) setSelected({})
              else { var n = {}; sources.forEach(function (s) { n[s.path] = true }); setSelected(n) }
            }, style: btn('secondary') }, all ? '取消全选' : '全选'),
          ]),
          err ? h('div', { key: 'err', style: { color: '#b91c1c', fontSize: 13 } }, err) : null,
          h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(300px,0.85fr)', gap: 14, alignItems: 'start' } }, [
            h('div', { key: 'sources', style: card({ maxHeight: 460, overflow: 'auto', padding: 0 }) },
              sources.length === 0 ? h('div', { style: { padding: 28, color: MUTED, textAlign: 'center' } }, [
                h('strong', { key: 't' }, '还没有可摄入的文本'),
                h('div', { key: 'p', style: { marginTop: 8, fontSize: 12.5 } }, '把材料放到 sources/incoming/，或直接在对话里把文件路径交给 Agent。正式 notes 要放在【主题】等分类目录。'),
              ]) : sources.filter(function (s) { return !ptr || s.path.toLowerCase().indexOf(ptr.toLowerCase()) >= 0 })
                .map(function (s, i) {
                  var checked = !!selected[s.path]
                  return h('label', {
                    key: i,
                    style: { display: 'flex', gap: 9, alignItems: 'center', padding: '8px 12px', borderBottom: '1px solid ' + BORDER, cursor: 'pointer', background: checked ? '#f2f8ff' : 'transparent' },
                  }, [
                    h('input', { key: 'c', type: 'checkbox', checked: checked, onChange: function () { toggle(s.path) } }),
                    h('span', { key: 'p', style: { flex: 1, fontSize: 12.5, wordBreak: 'break-all' } }, s.path.replace(/^raw\/sources\//, '')),
                    badge(s.origin === 'notes' ? (s.class === 'literature' ? '文献' : s.class === 'reflection' ? '感悟' : s.class === 'note' ? '笔记' : (s.class || '笔记')) : s.legacy ? '旧源' : '材料', s.origin === 'notes' ? '#7c3aed' : '#4a90d9'),
                    h('span', { key: 's', style: { fontSize: 11, color: MUTED } }, (s.size / 1024).toFixed(1) + 'K'),
                  ])
                })
            ),
            h('div', { key: 'jobs', style: { display: 'flex', flexDirection: 'column', gap: 10 } }, [
              h('div', { key: 'jt', style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
                h('strong', { key: 't' }, '摄入队列'),
                h('button', { key: 'c', onClick: function () { api('clearIngestJobs').then(function (r) { if (r.ok) setJobs(r.result.jobs || []) }) }, style: btn('secondary') }, '清理已完成'),
              ]),
              jobs.length === 0 ? h('div', { key: 'empty', style: { color: MUTED, padding: 18, textAlign: 'center' } }, '还没有摄入任务') :
                jobs.map(function (job, i) {
                  var one = job.items[0]
                  var pct = jobPercent(job)
                  var statusColor = job.status === 'completed' ? '#059669' : job.status === 'failed' || job.status === 'completed_with_errors' ? '#dc2626' : job.status === 'cancelled' ? '#6b7280' : ACCENT
                  return h('div', { key: i, style: card({ padding: 12 }) }, [
                    h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5 } }, [
                      h('span', { key: 's', style: { color: statusColor, fontWeight: 600 } }, job.status === 'running' ? '运行中' : job.status === 'completed' ? '已完成' : job.status === 'completed_with_errors' ? '部分失败' : job.status === 'queued' ? '排队中' : job.status),
                      h('span', { key: 'n', style: { color: MUTED } }, (job.done + job.skipped) + '/' + job.total),
                      h('span', { key: 'm', style: { marginLeft: 'auto', color: MUTED, fontSize: 11 } }, (job.model || '未指定模型')),
                    ]),
                    h('div', { key: 'bar', style: { height: 6, background: '#eef2f7', borderRadius: 99, margin: '8px 0', overflow: 'hidden' } },
                      h('div', { style: { width: pct + '%', height: '100%', background: statusColor, transition: 'width .3s' } })
                    ),
                    h('div', { key: 'pct', style: { fontSize: 11, color: MUTED, marginBottom: 6 } }, pct + '%' + (one ? ' · ' + one.phase : '')),
                    job.items.map(function (it, j) {
                      var right = it.status === 'done' ? (it.claims + ' 条') : it.status === 'skipped' ? '跳过' : it.status === 'failed' ? '失败' : (it.percent || 0) + '%'
                      var row = h('div', { key: 'r', style: { display: 'flex', gap: 6, fontSize: 11.5, color: MUTED, padding: '2px 0' } }, [
                        h('span', { key: 'i', style: { width: 16, textAlign: 'center' } }, it.status === 'done' ? '✓' : it.status === 'skipped' ? '↷' : it.status === 'failed' ? '✕' : it.status === 'running' ? '…' : '·'),
                        h('span', { key: 'p', style: { flex: 1, wordBreak: 'break-all' } }, it.source.replace(/^raw\/sources\//, '')),
                        h('span', { key: 's' }, right),
                      ])
                      var warn = it.warning ? h('div', { key: 'w', style: { fontSize: 11, color: '#b54708', padding: '0 0 2px 22px' } }, '⚠ ' + it.warning + (it.diagnostics ? `（尝试 ${it.diagnostics.attempts || 1} 次 · 输出 ${it.diagnostics.outputKind || '未知'}）` : '')) : null
                      if (warn && it.diagnostics) warn.title = JSON.stringify(it.diagnostics)
                      return h('div', { key: j }, [row, warn])
                    }),
                  ])
                }),
            ]),
          ]),
          needsProcessing.length ? h('div', { key: 'needs', style: card() }, [
            h('strong', { key: 't' }, '需要 worker 处理的材料（' + needsProcessing.length + '）'),
            h('div', { key: 'p', style: { color: MUTED, fontSize: 12.5, margin: '5px 0 10px' } }, 'PDF、图片、音频、PPT 等不会直接送入模型。请交给 worker 读取原始材料并写入 Markdown 缓存后再摄入。'),
            needsProcessing.slice(0, 12).map(function (s, i) {
              return h('div', { key: i, style: { display: 'flex', gap: 8, fontSize: 12, padding: '3px 0', color: MUTED } }, [
                h('span', { key: 'k', style: { minWidth: 74, color: '#b54708' } }, s.kind),
                h('span', { key: 'p', style: { flex: 1, wordBreak: 'break-all' } }, s.path),
              ])
            }),
            needsProcessing.length > 12 ? h('div', { key: 'more', style: { color: MUTED, fontSize: 12, marginTop: 5 } }, '其余 ' + (needsProcessing.length - 12) + ' 个从略') : null,
          ]) : null,
        ])
      }

      // ── 图谱页（浏览器渲染）──────────────────────────────────
      // 面板宽度有限，且滚轮/拖拽会被外层滚动容器抢走，所以图谱改由插件的
      // /__dsh-llm-wiki/graph 路由在真正的浏览器视口里渲染，这里只留入口。
      function GraphView(props) {
        var _c = useState(''), copied = _c[0], setCopied = _c[1]
        // 桌面壳里 location.origin 是 dsh-app://，浏览器打不开；只用 Host 下发、带插件 token 的本机 http 地址。
        var url = props.graphUrl || ''
        var open = function () {
          if (!url) { setCopied('地址还没就绪，稍后重试'); return }
          api('openGraph').then(function (r) {
            if (r.ok) {
              setCopied('已交给系统浏览器')
              setTimeout(function () { setCopied('') }, 2200)
              return
            }
            var w = window.open(url, '_blank')
            if (w) { try { w.opener = null } catch (e) { /* 忽略 */ } }
            else setCopied('没打开？复制下方地址到浏览器')
          }).catch(function () {
            var w = window.open(url, '_blank')
            if (!w) setCopied('没打开？复制下方地址到浏览器')
          })
        }
        var copy = function () {
          if (!url) { setCopied('地址还没就绪，稍后重试'); return }
          var write = navigator.clipboard && navigator.clipboard.writeText
            ? navigator.clipboard.writeText(url)
            : Promise.reject(new Error('no clipboard'))
          write.then(function () {
            setCopied('已复制')
            setTimeout(function () { setCopied('') }, 1800)
          }).catch(function () { setCopied('复制失败，请手动选中地址') })
        }
        var lineStyle = { fontSize: 13, color: MUTED, lineHeight: 1.95, marginBottom: 8 }
        return h('div', { style: { maxWidth: 780 } }, [
          h('div', { key: 'main', style: card() }, [
            h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } }, [
              h('div', { key: 't', style: { fontSize: 16, fontWeight: 650 } }, '知识图谱'),
              badge('独立页面渲染', '#4a90d9'),
            ]),
            h('div', { key: 'p1', style: lineStyle }, 'DSH 面板里只有一块窄区域，滚轮和拖拽还会被外层滚动容器抢走，之前的图谱缩放和拖动因此一直不跟手。现在图谱由插件单独开一个页面，在系统浏览器里用完整视口渲染，交互稳定。'),
            h('div', { key: 'p2', style: lineStyle }, '页面里可以：滚轮以光标为中心缩放、按住空白处拖拽平移、点击节点查看全部关系、按实体类型筛选、搜索实体名、调整节点上限。'),
            h('div', { key: 'btns', style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', margin: '16px 0 14px' } }, [
              h('button', { key: 'o', onClick: open, disabled: !url, style: Object.assign({}, btn('primary', !url), { fontSize: 13.5, padding: '8px 16px' }) }, '在浏览器打开图谱'),
              h('button', { key: 'c', onClick: copy, disabled: !url, style: btn('secondary', !url) }, copied || '复制链接'),
            ]),
            h('div', { key: 'lb', style: { fontSize: 12, color: MUTED, marginBottom: 4 } }, '本机地址（需要 DSH 正在运行；桌面壳的 dsh-app:// 浏览器打不开，所以这里给 http 地址）：'),
            h('code', {
              key: 'url',
              style: {
                display: 'block', padding: '8px 10px', background: '#f8fafc', border: '1px solid ' + BORDER,
                borderRadius: 7, fontSize: 12, wordBreak: 'break-all', fontFamily: 'ui-monospace, Consolas, monospace',
              },
            }, url || '正在读取本机地址…'),
          ]),
          h('div', { key: 'help', style: card({ marginTop: 12 }) }, [
            h('div', { key: 't', style: { fontSize: 13.5, fontWeight: 650, marginBottom: 8 } }, '页面里的操作'),
            h('div', { key: 'a', style: lineStyle }, '· 滚轮缩放：以鼠标位置为中心，不会跑到别处'),
            h('div', { key: 'b', style: lineStyle }, '· 拖拽平移：按住空白处拖动整张图，松手即停'),
            h('div', { key: 'c', style: lineStyle }, '· 点击节点：右侧列出它的全部关系，点关系里的对方可继续跳转'),
            h('div', { key: 'd', style: lineStyle }, '· 搜索与筛选：左上角输入实体名或选类型，回车定位到该实体'),
            h('div', { key: 'e', style: { fontSize: 12, color: MUTED, marginTop: 4 } }, '节点太多导致截断时，页面顶部会提示「已截断」，可把节点上限调到 2500。'),
          ]),
        ])
      }

      // ── 本体工程页 ───────────────────────────────────────────
      function OntologyView() {
        var _d = useState(null), detail = _d[0], setDetail = _d[1]
        var _l = useState(false), loading = _l[0], setLoading = _l[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var _sub = useState('classes'), sub = _sub[0], setSub = _sub[1]
        var _form = useState(null), form = _form[0], setForm = _form[1]
        var _val = useState(null), validation = _val[0], setValidation = _val[1]

        var load = useCallback(function () {
          setLoading(true)
          api('ontologyDetail').then(function (r) { setLoading(false); if (!r.ok) { setErr(r.error || '加载失败'); return } setDetail(r.result) })
            .catch(function (e) { setErr(String(e)); setLoading(false) })
        }, [])
        useEffect(function () { load() }, [])

        var submit = function () {
          if (!form || !form.name.trim()) return
          api('proposeOntology', form).then(function (r) {
            if (!r.ok) { setErr(r.error || '提交失败'); return }
            setForm(null); load()
          })
        }
        var act = function (action, id, reason) {
          api(action, { id: id, reason: reason }).then(function (r) {
            if (!r.ok) { setErr(r.error || '操作失败'); return }
            load()
          })
        }
        var validate = function () {
          api('validateOntology').then(function (r) { if (r.ok) setValidation(r.result) })
        }
        if (!detail) return h('div', { style: { color: MUTED, padding: 20 } }, loading ? '加载本体…' : (err || '无本体'))
        var pending = detail.proposals.filter(function (p) { return p.status === 'pending' })

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
          h('div', { key: 'head', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
            h('strong', { key: 't', style: { fontSize: 17 } }, '本体工程'),
            badge('v' + detail.version, '#475569'),
            h('span', { key: 's', style: { fontSize: 12, color: MUTED } }, detail.stats.classes + ' 类 · ' + detail.stats.properties + ' 关系 · ' + pending.length + ' 待审提案'),
            h('span', { key: 'sp', style: { flex: 1 } }),
            h('button', { key: 'v', onClick: validate, style: btn('secondary') }, '校验本体'),
            h('button', { key: 'p', onClick: function () { setForm({ kind: 'class', name: '', definition: {}, evidence: [], question: '' }) }, style: btn('primary') }, '＋ 提交提案'),
            h('button', { key: 'r', onClick: load, disabled: loading, style: btn('secondary', loading) }, '刷新'),
          ]),
          err ? h('div', { key: 'err', style: { color: '#b91c1c', fontSize: 13 } }, err) : null,
          validation ? h('div', { key: 'val', style: card({ borderLeft: '3px solid ' + (validation.ok ? '#059669' : '#dc2626') }) }, [
            h('strong', { key: 't' }, validation.ok ? '本体一致：无错误' : (validation.errors.length + ' 个错误')),
            validation.warnings.length ? h('div', { key: 'w', style: { fontSize: 12, color: '#b45309', marginTop: 4 } }, '警告：' + validation.warnings.join('；')) : null,
            validation.errors.length ? h('ul', { key: 'e', style: { margin: '6px 0 0', paddingLeft: 18, fontSize: 12, color: '#b91c1c' } }, validation.errors.map(function (x, i) { return h('li', { key: i }, x) })) : null,
          ]) : null,
          h('div', { key: 'subtabs', style: { display: 'flex', gap: 4, borderBottom: '1px solid ' + BORDER } }, [
            subtab('classes', '类'),
            subtab('properties', '关系'),
            subtab('proposals', '提案'),
            subtab('invariants', '不变式'),
            subtab('schema', 'schema.md'),
          ]),
          sub === 'classes' ? h('div', { key: 'c', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(260px,1fr))', gap: 10 } },
            detail.classes.map(function (c, i) {
              return h('div', { key: i, style: card() }, [
                h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
                  h('strong', { key: 'n' }, c.name), h('span', { key: 'i', style: { marginLeft: 'auto', fontSize: 12, color: MUTED } }, c.instances + ' 实例'),
                ]),
                h('div', { key: 'p', style: { fontSize: 12, color: MUTED, marginTop: 4 } }, '父类：' + (c.parent || '—')),
                c.disjoint_with && c.disjoint_with.length ? h('div', { key: 'd', style: { fontSize: 12, color: '#b91c1c', marginTop: 2 } }, '互斥：' + c.disjoint_with.join('、')) : null,
              ])
            })
          ) : null,
          sub === 'properties' ? h('div', { key: 'p', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            detail.properties.map(function (p, i) {
              return h('div', { key: i, style: card({ padding: 12 }) }, [
                h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
                  h('strong', { key: 'n', style: { fontFamily: 'monospace' } }, p.name),
                  badge(p.conflict === 'coexist' ? '并存' : '取代', p.conflict === 'coexist' ? '#7c3aed' : '#d97706'),
                  h('span', { key: 'u', style: { marginLeft: 'auto', fontSize: 12, color: MUTED } }, (p.usages || 0) + ' 条断言'),
                ]),
                h('div', { key: 'r', style: { fontSize: 12, color: MUTED, marginTop: 4 } }, (p.domain || []).join('|') + ' → ' + (p.range || []).join('|') + (p.transitive ? ' · 传递' : '') + (p.symmetric ? ' · 对称' : '')),
              ])
            })
          ) : null,
          sub === 'proposals' ? h('div', { key: 'pr', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            detail.proposals.length === 0 ? h('div', { style: { color: MUTED } }, '暂无提案') :
              detail.proposals.map(function (p, i) {
                return h('div', { key: i, style: card({ padding: 12 }) }, [
                  h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
                    badge(p.kind === 'class' ? '类' : '关系', '#475569'),
                    h('strong', { key: 'n' }, p.name),
                    badge(p.status, p.status === 'approved' ? '#059669' : p.status === 'rejected' ? '#dc2626' : '#d97706'),
                    h('span', { key: 't', style: { marginLeft: 'auto', fontSize: 11, color: MUTED } }, (p.createdAt || '').slice(0, 10)),
                  ]),
                  p.question ? h('div', { key: 'q', style: { fontSize: 12, color: MUTED, marginTop: 4 } }, '问题：' + p.question) : null,
                  p.status === 'pending' ? h('div', { key: 'a', style: { display: 'flex', gap: 6, marginTop: 8 } }, [
                    h('button', { key: 'ok', onClick: function () { act('approveOntologyProposal', p.id) }, style: btn('primary') }, '批准并入本体'),
                    h('button', { key: 'no', onClick: function () { var reason = prompt('驳回原因'); if (reason) act('rejectOntologyProposal', p.id, reason) }, style: btn('secondary') }, '驳回'),
                  ]) : null,
                  p.reason ? h('div', { key: 'r', style: { fontSize: 12, color: '#b91c1c', marginTop: 4 } }, '驳回原因：' + p.reason) : null,
                ])
              })
          ) : null,
          sub === 'invariants' ? h('div', { key: 'inv', style: card() },
            detail.invariants.map(function (x, i) { return h('div', { key: i, style: { padding: '6px 0', borderBottom: '1px solid ' + BORDER, fontFamily: 'monospace', fontSize: 13 } }, '• ' + x) })
          ) : null,
          sub === 'schema' ? h('pre', { key: 'sc', style: card({ fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 440, overflow: 'auto' }) }, detail.schema)
            : null,
          form ? h('div', { key: 'mask', style: { position: 'fixed', inset: 0, background: 'rgba(15,23,42,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999 } },
            h('div', { style: card({ width: 440, maxWidth: '90vw', boxShadow: '0 20px 60px rgba(0,0,0,.2)' }) }, [
              h('strong', { key: 't', style: { display: 'block', marginBottom: 10 } }, '提交本体提案'),
              h('select', { key: 'k', value: form.kind, onChange: function (e) { setForm(Object.assign({}, form, { kind: e.target.value })) }, style: inputStyle() }, [
                h('option', { key: 'c', value: 'class' }, '新增类'), h('option', { key: 'p', value: 'property' }, '新增关系'),
              ]),
              h('input', { key: 'n', value: form.name, onChange: function (e) { setForm(Object.assign({}, form, { name: e.target.value })) }, placeholder: form.kind === 'class' ? '类名，如 Standard' : '关系名，如 cites', style: inputStyle() }),
              form.kind === 'class'
                ? h('input', { key: 'par', value: form.definition.parent || '', onChange: function (e) { setForm(Object.assign({}, form, { definition: Object.assign({}, form.definition, { parent: e.target.value || null }) })) }, placeholder: '父类（可空）', style: inputStyle() })
                : h('div', { key: 'd', style: { display: 'flex', gap: 6 } }, [
                    h('input', { key: 'dom', value: (form.definition.domain || []).join(','), onChange: function (e) { setForm(Object.assign({}, form, { definition: Object.assign({}, form.definition, { domain: e.target.value.split(',').map(function (x) { return x.trim() }).filter(Boolean) }) })) }, placeholder: 'domain，如 Paper,Model', style: inputStyle('50%') }),
                    h('input', { key: 'rng', value: (form.definition.range || []).join(','), onChange: function (e) { setForm(Object.assign({}, form, { definition: Object.assign({}, form.definition, { range: e.target.value.split(',').map(function (x) { return x.trim() }).filter(Boolean) }) })) }, placeholder: 'range，如 Concept', style: inputStyle('50%') }),
                  ]),
              form.kind === 'property' ? h('select', { key: 'cf', value: form.definition.conflict || 'supersede', onChange: function (e) { setForm(Object.assign({}, form, { definition: Object.assign({}, form.definition, { conflict: e.target.value }) })) }, style: inputStyle() }, [
                h('option', { key: 's', value: 'supersede' }, '冲突策略：取代（事实类）'), h('option', { key: 'c', value: 'coexist' }, '冲突策略：并存（诠释类）'),
              ]) : null,
              h('input', { key: 'q', value: form.question, onChange: function (e) { setForm(Object.assign({}, form, { question: e.target.value })) }, placeholder: '这个类/关系能回答什么 competency question？', style: inputStyle() }),
              h('div', { key: 'b', style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 } }, [
                h('button', { key: 'x', onClick: function () { setForm(null) }, style: btn('secondary') }, '取消'),
                h('button', { key: 'ok', onClick: submit, style: btn('primary') }, '提交提案'),
              ]),
            ])
          ) : null,
        ])

        function subtab(id, label) {
          return h('button', { key: id, onClick: function () { setSub(id) }, style: {
            padding: '8px 14px', border: 'none', background: 'transparent', cursor: 'pointer',
            borderBottom: sub === id ? '2px solid ' + ACCENT : '2px solid transparent',
            fontWeight: sub === id ? 600 : 400,
          } }, label)
        }
        function inputStyle(width) {
          return { width: width || '100%', padding: '8px 10px', borderRadius: 7, border: '1px solid ' + BORDER, marginTop: 8, boxSizing: 'border-box', fontSize: 13 }
        }
      }

      // ── 其他页 ───────────────────────────────────────────────
      function ReviewView(props) {
        var _i = useState([]), items = _i[0], setItems = _i[1]
        var _s = useState(null), stats = _s[0], setStats = _s[1]
        var limit = (props && props.settings && props.settings.reviewLimit) || 40
        var load = useCallback(function () {
          api('reviewList', { limit: limit }).then(function (r) { if (r.ok) setItems(r.result.items || []) })
          api('reviewStats').then(function (r) { if (r.ok) setStats(r.result) })
        }, [limit])
        useEffect(function () { load() }, [])
        var act = function (action, id, reason) {
          api(action, { id: id, reason: reason }).then(load)
        }
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, [
          h('div', { key: 'h', style: { display: 'flex', gap: 10, alignItems: 'center' } }, [
            h('strong', { key: 't' }, '审阅队列'),
            stats ? h('span', { key: 's', style: { fontSize: 12, color: MUTED } }, '待审 ' + stats.pending + ' · 接受 ' + stats.accepted + ' · 驳回 ' + stats.rejected) : null,
            h('span', { key: 'sp', style: { flex: 1 } }),
            h('button', { key: 'r', onClick: load, style: btn('secondary') }, '刷新'),
          ]),
          items.length === 0 ? h('div', { key: 'e', style: { color: MUTED, padding: 30, textAlign: 'center' } }, '队列为空') :
            items.map(function (item, i) {
              var sev = severityLabel(item.severity)
              return h('div', { key: i, style: card({ padding: 12 }) }, [
                h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
                  badge(sev[0], sev[1]), h('strong', { key: 't', style: { fontSize: 14 } }, item.title),
                  h('span', { key: 'd', style: { marginLeft: 'auto', fontSize: 11, color: MUTED } }, (item.createdAt || '').slice(0, 16).replace('T', ' ')),
                ]),
                item.detail || item.payload ? h('div', { key: 'x', style: { fontSize: 11.5, color: MUTED, marginTop: 6, fontFamily: 'ui-monospace, monospace', maxHeight: 90, overflow: 'auto', background: '#f8fafc', padding: '6px 8px', borderRadius: 6 } }, JSON.stringify(item.payload || item.detail).slice(0, 500)) : null,
                h('div', { key: 'a', style: { display: 'flex', gap: 6, marginTop: 8 } }, [
                  h('button', { key: 'a', onClick: function () { act('reviewAccept', item.id) }, style: btn('primary') }, '接受'),
                  h('button', { key: 'r', onClick: function () { var x = prompt('驳回原因'); if (x) act('reviewReject', item.id, x) }, style: btn('secondary') }, '驳回'),
                  h('button', { key: 'd', onClick: function () { act('reviewDefer', item.id) }, style: btn('secondary') }, '延后'),
                ]),
              ])
            }),
        ])
      }

      function LibraryView() {
        var _h = useState(null), health = _h[0], setHealth = _h[1]
        var _i = useState(null), idx = _i[0], setIdx = _i[1]
        var _m = useState(''), msg = _m[0], setMsg = _m[1]
        var load = useCallback(function () {
          api('health').then(function (r) { if (r.ok) setHealth(r.result) })
          api('indexStats').then(function (r) { if (r.ok) setIdx(r.result) })
        }, [])
        useEffect(function () { load() }, [])
        var run = function (action, label) {
          setMsg(label + '…')
          api(action).then(function (r) { setMsg(r.ok ? (label + '完成') : (r.error || '失败')); load() })
        }
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } }, [
          h('div', { key: 'actions', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
            h('button', { key: 'a', onClick: function () { run('healthCheck', '体检') }, style: btn('primary') }, '立即体检'),
            h('button', { key: 'b', onClick: function () { run('scheduledScan', '一致性扫描') }, style: btn('secondary') }, '一致性扫描'),
            h('button', { key: 'c', onClick: function () { run('renderAll', '渲染') }, style: btn('secondary') }, '重新渲染'),
            h('button', { key: 'd', onClick: function () { run('rebuildIndex', '重建索引') }, style: btn('secondary') }, '重建索引'),
            h('button', { key: 'e', onClick: function () { run('regenSchema', '重建 schema') }, style: btn('secondary') }, '重建 schema'),
          ]),
          msg ? h('div', { key: 'm', style: { fontSize: 12, color: MUTED } }, msg) : null,
          health ? h('div', { key: 'stats', style: { display: 'flex', gap: 10, flexWrap: 'wrap' } }, [
            stat('页面', health.pages), stat('实体', health.entities), stat('断言', health.claims),
            stat('孤岛', health.orphanPages, health.orphanPages ? '#d97706' : '#059669'),
            stat('断言密度/页', health.claimDensityPerPage, health.claimDensityPerPage >= 3 ? '#059669' : '#d97706'),
            stat('本体版本', health.ontologyVersion),
          ]) : null,
          idx ? h('div', { key: 'idx', style: card() }, [
            h('strong', { key: 't', style: { display: 'block', marginBottom: 6 } }, '索引占用'),
            h('div', { key: 'a', style: { fontSize: 13 } }, 'index.md：' + idx.compactLines + ' 行 / ' + (idx.compactBytes / 1024).toFixed(1) + ' KB（紧凑导航）'),
            h('div', { key: 'b', style: { fontSize: 13, color: MUTED } }, 'index.full.md：' + idx.fullLines + ' 行 / ' + (idx.fullBytes / 1024).toFixed(1) + ' KB（完整目录，不注入 Agent）'),
            h('div', { key: 'n', style: { fontSize: 12, color: MUTED, marginTop: 6 } }, '系统提示只注入 purpose 与本体摘要，不读取整个索引。'),
          ]) : null,
          health ? h('div', { key: 'sugg', style: card() }, [
            h('strong', { key: 't', style: { display: 'block', marginBottom: 6 } }, '建议'),
            (health.suggestions && health.suggestions.length ? health.suggestions : ['指标正常']).map(function (x, i) { return h('div', { key: i, style: { fontSize: 12.5, padding: '3px 0' } }, '• ' + x) }),
          ]) : null,
        ])
      }

      function CostView() {
        var _r = useState(null), report = _r[0], setReport = _r[1]
        useEffect(function () { api('costReport').then(function (r) { if (r.ok) setReport(r.result) }) }, [])
        if (!report) return h('div', { style: { color: MUTED } }, '加载成本…')
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
          h('div', { key: 's', style: { display: 'flex', gap: 10, flexWrap: 'wrap' } }, [
            stat('调用', report.total.calls), stat('总 Token', report.total.totalTokens), stat('Prompt', report.total.promptTokens), stat('Completion', report.total.completionTokens),
          ]),
          h('div', { key: 'ops', style: card() }, [
            h('strong', { key: 't', style: { display: 'block', marginBottom: 8 } }, '按操作'),
            report.byOperation.map(function (o, i) {
              return h('div', { key: i, style: { display: 'flex', padding: '5px 0', borderBottom: '1px solid ' + BORDER, fontSize: 13 } }, [
                h('span', { key: 'k', style: { flex: 1 } }, o.key), h('span', { key: 'c' }, o.calls + ' 次'), h('span', { key: 't', style: { width: 110, textAlign: 'right' } }, o.totalTokens + ' token'),
              ])
            }),
          ]),
        ])
      }

      function ImportView() {
        var _p = useState(''), path = _p[0], setPath = _p[1]
        var _r = useState(null), result = _r[0], setResult = _r[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var go = function (action) {
          if (!path.trim()) return
          setErr('')
          api(action, { legacyRoot: path, obsidianRoot: path, maxPages: 200, maxNotes: 200 }).then(function (r) {
            if (!r.ok) { setErr(r.error || '导入失败'); return }
            setResult(r.result)
          })
        }
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 760 } }, [
          h('strong', { key: 't' }, '导入旧库'),
          h('input', { key: 'p', value: path, onChange: function (e) { setPath(e.target.value) }, placeholder: '旧 llm_wiki 库或 Obsidian 库路径', style: { padding: '9px 12px', borderRadius: 8, border: '1px solid ' + BORDER } }),
          h('div', { key: 'b', style: { display: 'flex', gap: 8 } }, [
            h('button', { key: 'l', onClick: function () { go('importLegacy') }, style: btn('primary') }, '导入旧 llm_wiki'),
            h('button', { key: 'o', onClick: function () { go('importObsidian') }, style: btn('secondary') }, '导入 Obsidian'),
          ]),
          err ? h('div', { key: 'e', style: { color: '#b91c1c', fontSize: 13 } }, err) : null,
          result ? h('div', { key: 'r', style: card() }, '扫描 ' + result.scanned + ' · 新建实体 ' + result.entities + ' · 跳过 ' + (result.skipped || 0) + ' · 断言 ' + result.claims + ' · 错误 ' + result.errors.length) : null,
        ])
      }

      function SyncView() {
        var _r = useState(null), report = _r[0], setReport = _r[1]
        var _l = useState(false), loading = _l[0], setLoading = _l[1]
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, [
          h('button', { key: 'b', onClick: function () { setLoading(true); api('syncScan').then(function (r) { setLoading(false); if (r.ok) setReport(r.result) }) }, disabled: loading, style: btn('secondary', loading) }, loading ? '扫描中…' : '扫描同步冲突'),
          report ? h('div', { key: 'r', style: card({ borderLeft: '3px solid ' + (report.hasConflict ? '#d97706' : '#059669') }) }, report.summary) : h('div', { key: 'h', style: { color: MUTED } }, '检查 verysync 等工具可能造成的多机修改冲突'),
        ])
      }

      function SettingsView(props) {
        var _s = useState(props.settings || {}), form = _s[0], setForm = _s[1]
        var _m = useState(''), msg = _m[0], setMsg = _m[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        useEffect(function () { if (props.settings) setForm(props.settings) }, [props.settings])
        var set = function (k, v) { setForm(Object.assign({}, form, { [k]: v })) }
        var save = function () {
          setErr(''); setMsg('保存中…')
          api('saveSettings', { settings: form }).then(function (r) {
            if (!r.ok) { setErr(r.error || '保存失败'); setMsg(''); return }
            setForm(r.result); setMsg('已保存'); props.onSaved && props.onSaved()
          })
        }
        var sw = function (label, key, desc) {
          var on = form[key] !== false
          return h('div', { key: key, style: card({ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 10 }) }, [
            h('div', { key: 't', style: { flex: 1 } }, [
              h('div', { key: 'l', style: { fontWeight: 600, fontSize: 13.5 } }, label),
              desc ? h('div', { key: 'd', style: { fontSize: 12, color: MUTED, marginTop: 2 } }, desc) : null,
            ]),
            h('button', {
              key: 'b', onClick: function () { set(key, !on) },
              style: {
                width: 44, height: 24, borderRadius: 99, border: 'none', cursor: 'pointer',
                background: on ? '#059669' : '#cbd5e1', position: 'relative', transition: 'background .15s',
              },
            }, h('span', { style: {
              position: 'absolute', top: 3, left: on ? 23 : 3, width: 18, height: 18, borderRadius: '50%',
              background: '#fff', transition: 'left .15s',
            } })),
          ])
        }
        return h('div', { style: { maxWidth: 760 } }, [
          h('h2', { key: 't', style: { margin: '0 0 4px', fontSize: 19 } }, '设置'),
          h('div', { key: 'sub', style: { fontSize: 12.5, color: MUTED, marginBottom: 14 } }, '这些设置保存在本机插件配置中，对所有库生效。'),
          h('div', { key: 'sec1', style: { fontWeight: 650, margin: '9px 0 8px' } }, '检索与打开'),
          h('div', { key: 'open', style: card({ marginBottom: 10 }) }, [
            h('div', { key: 'l', style: { fontWeight: 600, fontSize: 13.5, marginBottom: 6 } }, '点击检索结果的打开方式'),
            h('select', {
              key: 's', value: form.searchOpenMode || 'preview',
              onChange: function (e) { set('searchOpenMode', e.target.value) },
              style: { width: '100%', padding: '8px 10px', borderRadius: 7, border: '1px solid ' + BORDER },
            }, [
              h('option', { key: 'p', value: 'preview' }, '内置右侧预览（默认）'),
              h('option', { key: 'e', value: 'external' }, '系统默认应用（如 Obsidian）'),
              h('option', { key: 'n', value: 'none' }, '不打开，只查看摘要'),
            ]),
          ]),
          h('div', { key: 'sec2', style: { fontWeight: 650, margin: '14px 0 8px' } }, '图谱'),
          h('div', { key: 'graphnote', style: card({ marginBottom: 10 }) }, [
            h('div', { key: 't', style: { fontWeight: 600, fontSize: 13.5, marginBottom: 6 } }, '图谱在独立页面里显示'),
            h('div', { key: 'd', style: { fontSize: 12.5, color: MUTED, lineHeight: 1.85 } },
              '节点标签开关、节点上限、类型筛选和搜索都在「图谱」页打开后的浏览器页面里调整，不在这里配置。入口地址由 Host 每次签发（带插件 token），只要 DSH 在运行就能打开。'),
          ]),
          h('div', { key: 'sec3', style: { fontWeight: 650, margin: '14px 0 8px' } }, '摄入：并发'),
          h('div', { key: 'conc', style: card({ marginBottom: 10 }) }, [
            h('div', { key: 'l', style: { fontWeight: 600, fontSize: 13.5, marginBottom: 6 } }, '同时进行的摄入数'),
            h('select', {
              key: 's', value: String(form.maxIngestConcurrency || 1),
              onChange: function (e) { set('maxIngestConcurrency', Number(e.target.value)) },
              style: { width: 160, padding: '8px 10px', borderRadius: 7, border: '1px solid ' + BORDER },
            }, [1, 2, 3].map(function (n) {
              return h('option', { key: n, value: String(n) }, n + ' 个（' + (n === 1 ? '最稳，推荐' : '更容易被厂商限流') + '）')
            })),
            h('div', { key: 'd', style: { fontSize: 12, color: MUTED, marginTop: 4 } }, '单文件摄入与批量队列共享这个额度，超出的任务排队。'),
          ]),
          sw('摄入完成后自动重建页面与索引', 'autoRenderAfterIngest', '关闭后需在「库与索引」页手动重新渲染与重建索引。'),
          h('div', { key: 'rev', style: card({ marginBottom: 10 }) }, [
            h('div', { key: 'l', style: { fontWeight: 600, fontSize: 13.5, marginBottom: 6 } }, '审阅页每页显示条数'),
            h('input', {
              key: 'i', type: 'number', min: 1, max: 100, value: form.reviewLimit || 10,
              onChange: function (e) { set('reviewLimit', Number(e.target.value)) },
              style: { width: 120, padding: '7px 10px', borderRadius: 7, border: '1px solid ' + BORDER },
            }),
          ]),
          h('div', { key: 'sec4', style: { fontWeight: 650, margin: '14px 0 8px' } }, 'Agent 接入'),
          h('div', { key: 'agent', style: card({ display: 'flex', alignItems: 'center', gap: 10 }) }, [
            h('div', { key: 't', style: { flex: 1, fontSize: 13 } }, props.agentEnabled ? '已开启：每次模型步骤注入库摘要与工具清单。' : '未开启：Agent 仍可主动调用 wiki_* 工具，但系统提示不注入库摘要。'),
            h('button', { key: 'b', onClick: props.onToggleAgent, style: btn('secondary') }, props.agentEnabled ? '关闭' : '开启'),
          ]),
          h('div', { key: 'actions', style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 18 } }, [
            h('button', { key: 'save', onClick: save, style: btn('primary') }, '保存设置'),
            msg ? h('span', { key: 'm', style: { fontSize: 12, color: '#059669' } }, msg) : null,
            err ? h('span', { key: 'e', style: { fontSize: 12, color: '#b91c1c' } }, err) : null,
          ]),
        ])
      }

      // ── 摄入进行中：会话级红色进度卡 + 输入强锁 ───────────────
      // 只有「发起摄入的会话」锁定输入；别的会话不锁，只提示同模型占用。
      function IngestDock(props) {
        var _d = useState(null), data = _d[0], setData = _d[1]
        var _n = useState(Date.now()), now = _n[0], setNow = _n[1]
        var _s = useState(null), summary = _s[0], setSummary = _s[1]
        var lastActive = useRef([])
        var rootRef = useRef(null)

        var poll = useCallback(function () {
          api('listIngestJobs').then(function (r) {
            if (!r.ok) return
            var jobs = r.result.jobs || []
            setData({ jobs: jobs, slots: r.result.slots || null })
            var active = jobs.filter(function (j) { return ['running', 'queued', 'cancelling'].indexOf(j.status) >= 0 })
            var prev = lastActive.current
            var finished = prev.length ? jobs.filter(function (j) {
              return prev.indexOf(j.id) >= 0 && ['completed', 'completed_with_errors', 'cancelled'].indexOf(j.status) >= 0
            }) : []
            if (finished.length) setSummary({ at: Date.now(), job: finished[0] })
            lastActive.current = active.map(function (j) { return j.id })
          }).catch(function () { /* 网络抖动忽略 */ })
        }, [])
        useEffect(function () {
          poll()
          var t = setInterval(poll, 1500)
          return function () { clearInterval(t) }
        }, [])
        useEffect(function () {
          var t = setInterval(function () { setNow(Date.now()) }, 1000)
          return function () { clearInterval(t) }
        }, [])
        useEffect(function () {
          if (!summary) return
          var t = setTimeout(function () { setSummary(null) }, 3000)
          return function () { clearTimeout(t) }
        }, [summary])

        // 任务归属：Host 记录 sessionId 的（Agent 发起）直接用；
        // 面板里手动发起的批次没有 sessionId，由第一个看到它的会话认领，避免所有会话都被锁。
        var ownerOf = function (job) {
          if (job.sessionId) return job.sessionId
          try {
            var key = 'llm-wiki-job-owner:' + job.id
            var v = window.localStorage.getItem(key)
            if (!v && props.sessionId) {
              v = props.sessionId
              window.localStorage.setItem(key, v)
            }
            return v || ''
          } catch (e) { return '' }
        }
        var jobs = (data && data.jobs) || []
        var active = jobs.filter(function (j) { return ['running', 'queued', 'cancelling'].indexOf(j.status) >= 0 })
        var mine = props.sessionId ? active.filter(function (j) { return ownerOf(j) === props.sessionId }) : []
        var others = active.filter(function (j) { return mine.indexOf(j) < 0 })
        var interrupted = props.sessionId
          ? jobs.filter(function (j) { return j.status === 'interrupted' && ownerOf(j) === props.sessionId })
          : []
        var locked = mine.some(function (j) { return j.status === 'running' || j.status === 'queued' || j.status === 'cancelling' })

        // 输入锁：在输入框上方盖一层红框遮罩，并拦截交给输入框的按键。
        useEffect(function () {
          if (!locked) return
          var el = rootRef.current
          var boxEl = el
          while (boxEl && boxEl !== document.body) {
            if (boxEl.querySelector && boxEl.querySelector('textarea, [contenteditable="true"]')) break
            boxEl = boxEl.parentElement
          }
          // 只盖输入区，不盖整块 composer：否则「取消本次摄入」也会被 pointer-events 吃掉。
          var editableEl = boxEl?.querySelector?.('textarea, [contenteditable="true"]') || null
          var scrim = document.createElement('div')
          scrim.setAttribute('data-llm-wiki-ingest-lock', '1')
          scrim.style.cssText = 'position:fixed;z-index:9998;pointer-events:auto;border:2px solid #dc2626;border-radius:14px;background:rgba(254,242,242,.55);'
          var label = document.createElement('div')
          label.textContent = '摄入进行中，输入已锁定；完成或取消后自动解锁'
          label.style.cssText = 'position:absolute;left:50%;bottom:10px;transform:translateX(-50%);font:12px/1.4 system-ui;color:#b91c1c;background:#fff;border:1px solid #fecaca;border-radius:999px;padding:4px 10px;white-space:nowrap;'
          scrim.appendChild(label)
          document.body.appendChild(scrim)
          var place = function () {
            var target = editableEl || el
            if (!target) return
            var r = target.getBoundingClientRect()
            scrim.style.left = (r.left - 2) + 'px'
            scrim.style.top = (r.top - 2) + 'px'
            scrim.style.width = Math.max(80, r.width + 4) + 'px'
            scrim.style.height = Math.max(60, r.height + 4) + 'px'
          }
          place()
          window.addEventListener('resize', place)
          window.addEventListener('scroll', place, true)
          var onKey = function (e) {
            var t = e.target
            var editable = t && (
              t.tagName === 'TEXTAREA' ||
              (t.tagName === 'INPUT' && /^(text|search|url|email|password)$/i.test(t.type || 'text')) ||
              t.isContentEditable
            )
            if (!editable) return
            if (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete' || (e.key && e.key.length === 1)) {
              e.preventDefault()
              e.stopPropagation()
            }
          }
          document.addEventListener('keydown', onKey, true)
          if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
          return function () {
            window.removeEventListener('resize', place)
            window.removeEventListener('scroll', place, true)
            document.removeEventListener('keydown', onKey, true)
            if (scrim.parentNode) scrim.parentNode.removeChild(scrim)
          }
        }, [locked])

        function jobPercent(job) {
          var sum = 0
          var items = job.items || []
          for (var i = 0; i < items.length; i++) {
            var it = items[i]
            sum += (it.status === 'done' || it.status === 'skipped') ? 100 : (it.percent || 0)
          }
          return Math.round(sum / Math.max(items.length, 1))
        }
        function elapsed(job) {
          var t = Date.parse(job.createdAt || '') || now
          var sec = Math.max(0, Math.round((now - t) / 1000))
          return sec < 60 ? sec + 's' : Math.floor(sec / 60) + 'm' + (sec % 60) + 's'
        }
        function modelText(job) {
          return job.provider && job.model ? job.provider + ' / ' + job.model : '未指定模型'
        }
        function cancelJob(job) {
          api('cancelIngestJob', { id: job.id }).then(poll).catch(function () { /* ignore */ })
        }
        function resumeJob(job) {
          api('resumeIngestJob', { id: job.id }).then(poll).catch(function () { /* ignore */ })
        }
        function retryJob(job) {
          api('retryIngestJob', { id: job.id }).then(poll).catch(function () { /* ignore */ })
        }
        function itemRow(it, i) {
          var mark = it.status === 'done' ? '✓' : it.status === 'skipped' ? '↷' : it.status === 'failed' ? '✕' : it.status === 'running' ? '…' : it.status === 'cancelled' ? '—' : '·'
          return h('div', { key: i, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0', fontSize: 12 } }, [
            h('span', { key: 'm', style: { width: 14, textAlign: 'center', color: it.status === 'failed' ? '#b91c1c' : 'inherit' } }, mark),
            h('span', { key: 'p', style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(it.source).replace(/^raw\/sources\//, '')),
            h('span', { key: 'ph', style: { color: MUTED, fontSize: 11, whiteSpace: 'nowrap' } }, it.status === 'running' ? (it.phase || '') + ' ' + (it.percent || 0) + '%' : it.status === 'failed' ? '失败' : it.status === 'done' ? (it.claims || 0) + ' 条断言' : it.status === 'skipped' ? '跳过' : it.status === 'cancelled' ? '已取消' : '排队'),
          ])
        }
        function jobCard(job, withCancel) {
          var pct = jobPercent(job)
          var items = job.items || []
          return h('div', { key: job.id, style: { marginTop: 8 } }, [
            h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } }, [
              h('b', { key: 's', style: { color: '#b91c1c' } }, job.status === 'cancelling' ? '正在取消…' : job.status === 'queued' ? '排队中（等模型空闲）' : '正在摄入'),
              h('span', { key: 'm', style: { color: MUTED } }, modelText(job)),
              h('span', { key: 'p' }, (job.done + job.skipped) + '/' + job.total + ' · ' + pct + '%'),
              h('span', { key: 't', style: { color: MUTED } }, elapsed(job)),
              h('span', { key: 'sp', style: { flex: 1 } }),
              withCancel ? h('button', { key: 'c', onClick: function () { cancelJob(job) }, style: { fontSize: 11.5, padding: '3px 9px', borderRadius: 6, border: '1px solid #fca5a5', background: '#fff', color: '#b91c1c', cursor: 'pointer' } }, '取消本次摄入') : null,
            ]),
            h('div', { key: 'bar', style: { height: 5, background: '#fee2e2', borderRadius: 99, overflow: 'hidden', margin: '6px 0' } },
              h('div', { style: { width: pct + '%', height: '100%', background: '#dc2626', transition: 'width .3s' } })),
            h('div', { key: 'q', style: { maxHeight: 170, overflow: 'auto', paddingRight: 4 } },
              items.map(function (it, i) { return itemRow(it, i) })),
          ])
        }

        var dockStyle = { marginTop: 8, border: '1px solid #fca5a5', background: '#fff1f2', borderRadius: 10, padding: '10px 12px' }

        if (summary && !locked) {
          var sj = summary.job
          var okAll = sj.status === 'completed'
          return h('div', { key: 'sum', style: Object.assign({}, dockStyle, { borderColor: okAll ? '#86efac' : '#fed7aa', background: okAll ? '#f0fdf4' : '#fffbeb' }) }, [
            h('div', { key: 't', style: { fontSize: 12.5, fontWeight: 600, color: okAll ? '#166534' : '#b45309' } },
              (okAll ? '✓ 摄入完成' : '⚠ 摄入结束（有失败/取消）') + '：完成 ' + (sj.done || 0) + ' · 跳过 ' + (sj.skipped || 0) + ' · 失败 ' + (sj.failed || 0)),
            h('div', { key: 'd', style: { fontSize: 11.5, color: MUTED, marginTop: 3 } }, '失败项留在「摄入」页可重试；这个提示 3 秒后自动消失'),
          ])
        }

        if (locked) {
          return h('div', { key: 'dock', ref: rootRef, style: dockStyle }, [
            h('div', { key: 'h', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
              h('b', { key: 't', style: { color: '#b91c1c', fontSize: 13 } }, '⚠ 摄入进行中 · 本会话输入已锁定'),
              h('span', { key: 'd', style: { fontSize: 11.5, color: '#b91c1c' } }, '请等完成或取消；切换其他会话不影响任务'),
            ]),
            mine.map(function (j) { return jobCard(j, true) }),
          ])
        }

        if (interrupted.length) {
          return h('div', { key: 'int', ref: rootRef, style: Object.assign({}, dockStyle, { background: '#fffbeb', borderColor: '#fcd34d' }) }, [
            h('div', { key: 'h', style: { fontSize: 12.5, fontWeight: 600, color: '#b45309' } }, '有摄入任务被中断（DSH 重开或上次取消）'),
            interrupted.slice(0, 2).map(function (j) {
              return h('div', { key: j.id, style: { marginTop: 8, fontSize: 12 } }, [
                h('div', { key: 'i', style: { color: MUTED, marginBottom: 6 } }, modelText(j) + ' · ' + (j.done + j.skipped) + '/' + j.total + ' 已完成'),
                h('button', { key: 'r', onClick: function () { resumeJob(j) }, style: btn('primary') }, '继续未完成的部分'),
                j.failed ? h('button', { key: 't', onClick: function () { retryJob(j) }, style: Object.assign({}, btn('secondary'), { marginLeft: 8 }) }, '只重试失败项') : null,
              ])
            }),
          ])
        }

        if (others.length) {
          var m = modelText(others[0])
          return h('div', { key: 'o', ref: rootRef, style: { marginTop: 8, border: '1px solid #fecaca', background: '#fff7f7', borderRadius: 8, padding: '6px 10px', fontSize: 12, color: '#b91c1c' } },
            '另一会话正在摄入（' + m + '）；当前会话不锁定，但同款模型调用会排队，避免并发被限流。')
        }
        // 常驻 0 高锚点：锁定时用它找输入框位置。
        return h('div', { key: 'idle', ref: rootRef, style: { height: 0 } })
      }

      // ── P1 轻量概览：重界面进 Studio，DSH 只保留检索、摄入与本页 ──
      function OverviewView(props) {
        var _d = useState(null), data = _d[0], setData = _d[1]
        var _l = useState(true), loading = _l[0], setLoading = _l[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var _s = useState(false), scanning = _s[0], setScanning = _s[1]
        var load = useCallback(function () {
          setLoading(true)
          api('getStudioSummary').then(function (r) {
            if (r.ok) setData(r.result)
            else setErr(r.error || '读取概览失败')
          }).catch(function (e) { setErr(String(e)) }).finally(function () { setLoading(false) })
        }, [])
        useEffect(function () { load() }, [])
        var scan = function () {
          setScanning(true); setErr('')
          api('scanNotes').then(function (r) {
            if (r.ok) setData(r.result)
            else setErr(r.error || '扫描失败')
          }).catch(function (e) { setErr(String(e)) }).finally(function () { setScanning(false) })
        }
        var openStudio = function () {
          api('openStudio').then(function (r) { if (!r.ok) setErr(r.error || 'Studio 尚未就绪') })
        }
        var counts = data && data.notes ? data.notes.counts || {} : {}
        var sync = data && data.sync ? data.sync : {}
        return h('div', null, [
          h('div', { key: 'hero', style: card({ padding: 20, marginBottom: 14, background: 'linear-gradient(135deg,#f5f8ff,#fbf7ff)' }) }, [
            h('h2', { key: 't', style: { margin: '0 0 7px', fontSize: 21 } }, '笔记只留一份，知识持续演进'),
            h('p', { key: 'p', style: { margin: '0 0 15px', color: MUTED, maxWidth: 760, fontSize: 13.5 } },
              'Obsidian 只挂载 notes/；外部证据放在 sources/；wiki 页面由断言生成。完整分类、同步健康和新手引导已迁到浏览器 Studio。'),
            h('div', { key: 'a', style: { display: 'flex', gap: 9, flexWrap: 'wrap' } }, [
              h('button', { key: 'ingest', onClick: props.onStartIngest, style: btn('primary') }, '开始摄入'),
              h('button', { key: 'studio', onClick: openStudio, style: btn('secondary') }, '打开 Wiki Studio'),
              h('button', {
                key: 'settings',
                onClick: function () { api('openStudio', { view: 'settings' }).then(function (r) { if (!r.ok) setErr(r.error || '设置页尚未就绪') }) },
                style: btn('secondary'),
                title: '在浏览器 Studio 中设置模型、摄入与检索',
              }, '设置'),
              h('button', { key: 'scan', onClick: scan, disabled: scanning, style: btn('secondary', scanning) }, scanning ? '正在扫描…' : '扫描笔记分类'),
              h('button', { key: 'graph', onClick: function () { api('openGraph') }, style: btn('secondary') }, '打开图谱'),
            ]),
          ]),
          err ? h('div', { key: 'err', style: { color: '#b91c1c', marginBottom: 12 } }, err) : null,
          loading && !data ? h('div', { key: 'loading', style: { color: MUTED, padding: 20 } }, '正在读取知识库…') : null,
          data ? h('div', { key: 'stats', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(145px,1fr))', gap: 10, marginBottom: 14 } }, [
            stat('已登记笔记', data.notes.index.total),
            stat('实体', data.health.entities),
            stat('断言', data.health.claims),
            stat('待复验', sync.claimStale || 0, sync.claimStale ? '#b54708' : '#059669'),
          ]) : null,
          data ? h('div', { key: 'panels', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(280px,1fr))', gap: 12 } }, [
            h('div', { key: 'classes', style: card() }, [
              h('strong', { key: 't' }, '笔记分类'),
              h('p', { key: 'p', style: { color: MUTED, fontSize: 12.5 } }, '规则作用于整个 notes/（含子目录），支持通配忽略与自定义类别；根目录文件视为草稿。'),
              h('div', { key: 'chips', style: { display: 'flex', flexWrap: 'wrap', gap: 7 } }, [
                badge('主笔记 ' + (counts.note || 0), '#4a90d9'),
                badge('文献 ' + (counts.literature || 0), '#059669'),
                badge('感悟 ' + (counts.reflection || 0), '#d97706'),
                badge('排除 ' + (counts.excluded || 0), '#94a3b8'),
                ...Object.keys(counts).filter(function (key) { return !['total', 'files', 'rootFiles', 'unmatched', 'warnings', 'skipped', 'note', 'literature', 'reflection', 'technical', 'excluded'].includes(key) }).map(function (key) {
                  return badge(key + ' ' + (counts[key] || 0), '#7c3aed')
                }),
              ]),
              data.notes.rootFiles.length ? h('div', { key: 'root', style: { marginTop: 12, color: '#b54708', fontSize: 12.5 } }, data.notes.rootFiles.length + ' 个根目录文件未归档，不会入库') : null,
              data.notes.unmatched.length ? h('div', { key: 'unmatched', style: { marginTop: 7, color: '#b54708', fontSize: 12.5 } }, data.notes.unmatched.length + ' 个目录未分类，已保守排除') : null,
            ]),
            h('div', { key: 'health', style: card() }, [
              h('strong', { key: 't' }, '同步健康'),
              h('p', { key: 'p', style: { color: MUTED, fontSize: 12.5 } }, 'P1 提供分类、索引与复验状态；完整版本时钟在 P2 接入。'),
              h('div', { key: 'rows', style: { display: 'grid', gap: 8, fontSize: 13 } }, [
                h('span', { key: 'dirty', style: { color: sync.noteDirty ? '#b54708' : '#059669' } }, sync.noteDirty ? sync.noteDirty + ' 篇笔记待同步' : '✓ 笔记索引已对齐'),
                h('span', { key: 'conflict', style: { color: sync.conflicts ? '#b42318' : '#059669' } }, sync.conflicts ? sync.conflicts + ' 个块级冲突' : '✓ 没有笔记块冲突'),
                h('span', { key: 'clock', style: { color: MUTED } }, '完整 changeset 与版本时钟：P2'),
              ]),
            ]),
          ]) : null,
        ])
      }

      // ── 主面板 ───────────────────────────────────────────────
      function Panel() {
        var _c = useState(null), cfg = _c[0], setCfg = _c[1]
        var _d = useState(''), draft = _d[0], setDraft = _d[1]
        var _v = useState(false), showVaults = _v[0], setShowVaults = _v[1]
        var _e = useState(''), err = _e[0], setErr = _e[1]
        var _l = useState(false), loading = _l[0], setLoading = _l[1]

        var loadCfg = useCallback(function () {
          api('getConfig').then(function (r) { if (r.ok) { setCfg(r.result); setDraft(r.result.activeVault || '') } })
        }, [])
        useEffect(function () { loadCfg() }, [])

        var toggleAgent = function () {
          var next = !(cfg && cfg.agentEnabled)
          api('setAgentEnabled', { enabled: next }).then(function (r) { if (r.ok) loadCfg() })
        }
        var openStudio = function (view) {
          api('openStudio', view ? { view: view } : {}).then(function (r) { if (!r.ok) setErr(r.error || '工作台尚未就绪') })
        }
        var newVault = function () {
          var p = draft.trim(); if (!p) { setErr('先填写新库目录路径'); return }
          setLoading(true); setErr('')
          api('setVault', { vault: p, name: p.split(/[\\/]/).pop() }).then(function (r) {
            if (!r.ok) { setErr(r.error || '保存失败'); setLoading(false); return }
            return api('initVault', { vault: p }).then(function (r2) {
              if (!r2.ok) { setErr(r2.error || '初始化失败'); setLoading(false); return }
              return api('rebuildIndex').catch(function () {}).finally(function () { setLoading(false); loadCfg() })
            })
          }).catch(function (e) { setErr(String(e)); setLoading(false) })
        }
        var openVault = function () {
          var p = draft.trim(); if (!p) { setErr('先填写已建库目录路径'); return }
          setLoading(true); setErr('')
          api('setVault', { vault: p, name: p.split(/[\\/]/).pop() }).then(function (r) {
            if (!r.ok) { setErr(r.error || '打开失败'); setLoading(false); return }
            setLoading(false); setShowVaults(false); loadCfg()
          }).catch(function (e) { setErr(String(e)); setLoading(false) })
        }
        var switchVault = function (p) {
          api('setActiveVault', { path: p }).then(function (r) { if (r.ok) { setShowVaults(false); setDraft(p); loadCfg() } })
        }
        // 库 = 工作区。默认跟随会话工作区；只有显式「固定」才全局锁到一个库。
        var toggleFixed = function () {
          if (cfg && cfg.fixedVault) {
            api('setFixedVault', { path: null }).then(function (r) {
              if (!r.ok) { setErr(r.error || '保存失败'); return }
              setErr(''); loadCfg()
            }).catch(function (e) { setErr(String(e)) })
            return
          }
          var p = String(draft || '').trim() || (cfg && cfg.activeVault) || ''
          if (!p) { setErr('先填写要固定的库目录'); return }
          api('setFixedVault', { path: p }).then(function (r) {
            if (!r.ok) { setErr(r.error || '保存失败'); return }
            setErr(''); loadCfg()
          }).catch(function (e) { setErr(String(e)) })
        }
        var removeVault = function (v) {
          var label = v.name || v.path
          if (!window.confirm('仅从列表移除「' + label + '」？\n\n不会删除磁盘上的任何文件，之后可以重新添加。')) return
          api('removeVault', { path: v.path }).then(function (r) {
            if (!r.ok) { setErr(r.error || '移除失败'); return }
            setErr(''); loadCfg()
          }).catch(function (e) { setErr(String(e)) })
        }

        return h('div', { style: { font: FONT, padding: '18px 22px 28px', maxWidth: 1400, margin: '0 auto', minHeight: '100%', boxSizing: 'border-box' } }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' } }, [
            h('div', { key: 'brand', style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
              h('div', { key: 'i', style: { width: 26, height: 26, borderRadius: 7, background: 'linear-gradient(135deg,#4a90d9,#7c3aed)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14 } }, '◇'),
              h('strong', { key: 't', style: { fontSize: 17, letterSpacing: '.2px' } }, 'LLM Wiki Plus'),
            ]),
            h('span', { key: 'sp', style: { flex: 1 } }),
            cfg && cfg.agentEnabled ? badge('Agent 已接入', '#059669') : badge('Agent 未接入', '#94a3b8'),
            cfg ? h('button', { key: 'ag', onClick: toggleAgent, style: btn('secondary') }, cfg.agentEnabled ? '关闭接入' : '接入 Agent') : null,
            h('button', {
              key: 'open-studio',
              onClick: function () { openStudio() },
              style: btn('primary'),
              title: '打开浏览器工作台（摄入、设置、审阅、本体等）',
            }, '打开工作台'),
          ]),
          h('div', { key: 'vault', style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' } }, [
            h('span', { key: 'l', style: { fontSize: 12, color: MUTED } }, '库'),
            h('input', { key: 'i', value: draft, onChange: function (e) { setDraft(e.target.value) }, placeholder: 'D:\\path\\to\\vault', style: { flex: '1 1 320px', padding: '6px 10px', borderRadius: 7, border: '1px solid ' + BORDER, fontFamily: 'monospace', fontSize: 12 } }),
            h('button', { key: 'new', onClick: newVault, disabled: loading, style: btn('secondary', loading), title: '把一个新的空白文件夹初始化为 wiki 仓库' }, '新建'),
            h('button', { key: 'open', onClick: openVault, disabled: loading, style: btn('secondary', loading), title: '直接打开已建立的 wiki 仓库（不重新初始化）' }, '打开'),
            cfg && cfg.vaults && cfg.vaults.length > 1 ? h('button', { key: 'sw', onClick: function () { setShowVaults(!showVaults) }, style: btn('secondary') }, '切换库 (' + cfg.vaults.length + ')') : null,
          ]),
          h('div', { key: 'bind', style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', fontSize: 12, color: MUTED } }, [
            h('span', { key: 't' },
              cfg && cfg.fixedVault
                ? '已固定到该库：会话里不再跟随工作区（只有取消固定才恢复）'
                : '跟随工作区：会话里 Agent 只读写当前工作区；这里填的目录只在没有会话上下文的工作台里当默认库'),
            cfg ? h('button', {
              key: 'b', onClick: toggleFixed,
              style: Object.assign(btn('secondary'), { padding: '2px 8px', fontSize: 11.5 }),
              title: cfg.fixedVault ? '取消固定，回到跟随工作区' : '把当前库固定下来，覆盖所有会话的工作区绑定',
            }, cfg.fixedVault ? '取消固定' : '固定到当前库') : null,
          ]),
          showVaults && cfg && cfg.vaults ? h('div', { key: 'vl', style: card({ marginBottom: 12, padding: 0 }) },
            cfg.vaults.map(function (v, i) {
              var active = v.path === cfg.activeVault
              return h('div', {
                key: i, onClick: function () { switchVault(v.path) },
                style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 8px 8px 12px', borderBottom: i < cfg.vaults.length - 1 ? '1px solid ' + BORDER : 'none', cursor: 'pointer', background: active ? '#f2f8ff' : 'transparent', fontSize: 12.5 },
              }, [
                h('div', { key: 'n', style: { flex: 1, minWidth: 0 } }, [
                  h('div', { key: 'a', style: { fontWeight: active ? 600 : 500 } }, (v.name || v.path) + (active ? '   ✓ 使用中' : '')),
                  h('div', { key: 'b', style: { fontSize: 11, color: MUTED, fontFamily: 'ui-monospace, Consolas, monospace', wordBreak: 'break-all' } }, v.path),
                ]),
                active
                  ? h('span', { key: 'x', title: '当前正在使用的库不能移除，请先切换到其他库', style: { width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, color: '#cbd5e1', cursor: 'not-allowed', fontSize: 11 } }, '✕')
                  : h('button', { key: 'x', title: '从列表移除（不删除文件）', onClick: function (e) { e.stopPropagation(); removeVault(v) }, style: { width: 22, height: 22, padding: 0, lineHeight: 1, borderRadius: 6, border: '1px solid ' + BORDER, background: '#fff', color: '#94a3b8', cursor: 'pointer', fontSize: 11 } }, '✕'),
              ])
            })
          ) : null,
          err ? h('div', { key: 'err', style: { color: '#b91c1c', fontSize: 13, marginBottom: 10 } }, err) : null,
          h('div', { key: 'hint', style: { color: MUTED, fontSize: 12.5 } },
            '快速检索在顶部工具栏；摄入、设置与更多管理在浏览器工作台。'),
        ])
      }

      // ── 注册 ─────────────────────────────────────────────────
      return {
        name: 'dsh-llm-wiki-plus',
        // topTools 是可选服务：DSH 0.3.0-rc.5 等环境没有该服务，不能作为必需注入，
        // 否则 client fiber 会一直 pending（waiting for activation）。只在宿主提供时再注册顶栏入口。
        inject: ['slots'],
        apply: function (ctx) {
          ctx.slots.inject('main', function () {
            return ctx.slots.register({ name: 'main', key: 'llm-wiki', label: 'LLM Wiki', order: 10 }, Panel)
          })
          ctx.slots.inject('conversation.composer.dock', function () {
            return ctx.slots.register({ name: 'conversation.composer.dock', id: 'llm-wiki-ingest', order: 60 }, IngestDock)
          })
          ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register({
              name: 'sidebar.panellist', id: 'llm-wiki', order: 45,
              label: function () { return 'LLM Wiki' },
            }, function () { return h('span', { style: { fontSize: 18, lineHeight: 1 } }, '◇') })
          })
          try {
            let topTools = ctx.topTools
            if (!topTools && typeof ctx.get === 'function') topTools = ctx.get('topTools')
            if (!topTools && typeof window !== 'undefined') topTools = window.__dshTopTools
            if (topTools && typeof topTools.register === 'function') {
              topTools.register({
                id: 'llm-wiki-plus:search',
                title: 'Wiki 搜索',
                order: 49,
                description: '独立快速检索页：断言 / 实体 / 页面，高亮命中。',
                Component: function (props) {
                  return h('div', { style: { width: props.size.width, height: props.size.height, overflow: 'auto', padding: 24, boxSizing: 'border-box', font: FONT } }, h(SearchView))
                },
              })
              topTools.register({
                id: 'llm-wiki-plus:main',
                title: 'LLM Wiki',
                order: 50,
                description: '知识库轻入口：快速检索、同步概览与 Wiki Studio。',
                Component: function (props) {
                  return h('div', { style: { width: props.size.width, height: props.size.height, overflow: 'auto' } }, h(Panel))
                },
              })
            }
          } catch (e) {
            console.warn('[dsh-llm-wiki-plus] topTools register failed', e)
          }
        },
      }
    },
  })
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null)

    /* -------------------------------------------------- V4 PanelBody & Boot --- */
    function PanelBody() {
      const [state, setState] = useState(null)
      const [tab, setTab] = useState('start')
      const [modelPane, setModelPane] = useState('library')
      const [runtimeCategory, setRuntimeCategory] = useState('all')
      const [settingsPane, setSettingsPane] = useState('connect')
      const [settings, setSettings] = useState(() => settingsFrom({}))
      const [settingsDirty, setSettingsDirty] = useState(false)
      const [multiSlots, setMultiSlots] = useState([])
      const [taskCatalog, setTaskCatalog] = useState([])
      const [readError, setReadError] = useState('')
      const [reconnecting, setReconnecting] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [pending, setPending] = useState('')
      const [slow, setSlow] = useState(false)
      const [conflict, setConflict] = useState(false)
      const [confirming, setConfirming] = useState('')
      const [pendingSwitch, setPendingSwitch] = useState('')
      const [installPicker, setInstallPicker] = useState(null)
      const [diagnostics, setDiagnostics] = useState(null)
      const [logs, setLogs] = useState(null)
      const [hubQuery, setHubQuery] = useState('')
      const [hubFilter, setHubFilter] = useState('all')
      const [hubMirror, setHubMirror] = useState('')
      const [hubResults, setHubResults] = useState([])
      const [hubSearching, setHubSearching] = useState(false)
      const [localModelQuery, setLocalModelQuery] = useState('')
      const [localModelFilter, setLocalModelFilter] = useState('all')
      const [logQuery, setLogQuery] = useState('')
      const [logOnlyWarnErr, setLogOnlyWarnErr] = useState(false)
      const [hub, setHub] = useState({ open: false, repo: '', loading: false, files: [], pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '' })
      const [bootDlg, setBootDlg] = useState(null)
      const [bootStatus, setBootStatus] = useState(null)
      const [modals, setModals] = useState({ addSlot: null, args: null, tasks: null, idle: null, rename: null, slotBackend: null, baseWizard: false })
      const [baseWizardDismissed, setBaseWizardDismissed] = useState(false)
      const [copied, setCopied] = useState(false)

      const gate = useRef({
        gen: 0, pending: false, disposed: false, rev: '', csrf: '',
        readCtl: null, writeCtl: null, hubDlCtl: null, hubDlBusy: false,
        copyTimer: null, diagSeq: 0, slotsSeq: 0, pollFailCount: 0, hasState: false,
        overlay: null, slowTimer: null,
        dirtySettings: false, dirtyKeys: new Set(),
      })

      const s = state || {}
      const c = s.config || {}
      const rt = runtimeOf(s)
      const backends = backendsOf(s)
      const health = healthOf(s)
      const updates = updatesOf(s)
      const inference = s.inference || {}
      const allModels = modelsOf(s)
      const npuPresent = hasNpu(s)
      const busy = !!pending
      const slots = Array.isArray(rt.slots) ? rt.slots : []
      const slotReadyCount = slots.filter((x) => x && x.ready === true).length
      const currentBackend = c.backendPref || inference.selected || (backends.chosen && backends.chosen.id) || ''
      const isModeInstalled = (m) => {
        if (!npuPresent && NPU_FRAMEWORKS.indexOf(m.id) >= 0) return false
        if (m.id === currentBackend) return true
        if (!state) return true
        if (String(m.id).startsWith('strata-')) {
          if (!(backends && backends.strata && backends.strata.available)) return false
          const instStrata = Array.isArray(c.strataInstalledBackends) ? c.strataInstalledBackends : []
          if (instStrata.length > 0) return instStrata.indexOf(m.id) >= 0
          return Array.isArray(backends.strata.variants) && backends.strata.variants.some((v) => v && v.id === m.id && v.installed)
        }
        if (m.id === 'amd-hybrid') {
          const ogaOpt = Array.isArray(inference.options) ? inference.options.find((o) => o && o.id === 'amd-hybrid') : null
          const ogaInfo = (inference && inference.oga) || null
          return !!(
            (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
            || (ogaInfo && (ogaInfo.installed || ogaInfo.available || ogaInfo.ready))
            || (s.hybrid && s.hybrid.available)
            || ((backends && backends.list) || []).some((b) => b && b.id === 'amd-hybrid' && b.installed)
          )
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === m.id && b.installed)
      }
      const visibleModes = MODES.filter(isModeInstalled)
      const view = runtimeView(s, gate.current.overlay)
      const apiBase = apiBaseOf(s)

      function absorb(data, partial) {
        if (!data || typeof data !== 'object' || gate.current.disposed) return
        if (data.csrfToken) gate.current.csrf = String(data.csrfToken)
        if (data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
        setState((prev) => partial ? { ...(prev || {}), ...data } : data)
        if (!partial && data.config) {
          const fresh = settingsFrom(data.config)
          if (!gate.current.dirtySettings || !gate.current.dirtyKeys || gate.current.dirtyKeys.size === 0) {
            setSettings(fresh)
          } else {
            setSettings((prev) => {
              const next = { ...fresh }
              gate.current.dirtyKeys.forEach((k) => { next[k] = prev[k] })
              return next
            })
          }
        }
      }

      async function requestJson(suffix, options = {}) {
        const res = await fetch(ROUTE + '/' + suffix, options)
        let data = null
        try { data = await res.json() } catch { data = null }
        return { res, data }
      }

      async function postQuiet(suffix, payload = {}) {
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const { res, data } = await requestJson(suffix, { method: 'POST', headers, body: JSON.stringify(payload || {}) })
          return { ok: !!(res && res.ok), data }
        } catch {
          return { ok: false, data: null }
        }
      }

      async function refresh(manual) {
        if (gate.current.disposed || (gate.current.pending && !manual)) return
        if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.readCtl = ctl
        const genAtStart = gate.current.gen
        try {
          const { res, data } = await requestJson('state', { signal: ctl.signal })
          if (gate.current.disposed || genAtStart !== gate.current.gen) return
          if (!res.ok || !data) {
            gate.current.pollFailCount = (gate.current.pollFailCount || 0) + 1
            if (!manual && gate.current.hasState && gate.current.pollFailCount < 2) {
              setReconnecting(true)
            } else {
              setReconnecting(false)
              setReadError('状态读取失败（HTTP ' + res.status + '）')
            }
            return
          }
          gate.current.pollFailCount = 0
          gate.current.hasState = true
          setReconnecting(false)
          setReadError('')
          absorb(data, false)
          if (manual) {
            setConflict(false)
            refreshMultiSlots()
            refreshBootStatus()
          }
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) {
            gate.current.pollFailCount = (gate.current.pollFailCount || 0) + 1
            if (!manual && gate.current.hasState && gate.current.pollFailCount < 2) {
              setReconnecting(true)
            } else {
              setReconnecting(false)
              setReadError(errText(e))
            }
          }
        } finally {
          if (gate.current.readCtl === ctl) gate.current.readCtl = null
        }
      }

      async function refreshMultiSlots() {
        if (gate.current.disposed) return
        const seq = (gate.current.slotsSeq || 0) + 1
        gate.current.slotsSeq = seq
        try {
          const { res, data } = await requestJson('slots')
          if (res.ok && data && !gate.current.disposed && gate.current.slotsSeq === seq) {
            if (Array.isArray(data.slots)) setMultiSlots(data.slots)
            if (Array.isArray(data.taskCatalog)) setTaskCatalog(data.taskCatalog)
          }
        } catch {}
      }

      async function refreshBootStatus() {
        if (gate.current.disposed) return
        try {
          const { res, data } = await requestJson('boot/status')
          if (res.ok && data && !gate.current.disposed) setBootStatus(data)
        } catch {}
      }

      async function post(suffix, body, label, onSuccess) {
        if (gate.current.disposed || gate.current.pending) return
        const payload = CONFIRM_ROUTES.indexOf(suffix) >= 0 ? { ...(body || {}), confirm: true } : { ...(body || {}) }
        gate.current.pending = true
        gate.current.gen += 1
        setPending(label || suffix)
        setError('')
        setSlow(false)
        if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
        if (gate.current.slowTimer) clearTimeout(gate.current.slowTimer)
        gate.current.slowTimer = setTimeout(() => { if (!gate.current.disposed && gate.current.pending) setSlow(true) }, SLOW_LOAD_MS)
        const ctl = new AbortController()
        gate.current.writeCtl = ctl
        let autoPollTimer = null
        if (suffix === 'omni/prepare-and-start') {
          autoPollTimer = setInterval(() => {
            if (gate.current.disposed) return
            requestJson('omni/prepare-status').then(({ res: pr, data: pd }) => {
              if (!gate.current.disposed && pr.ok && pd && pd.autopilot) {
                setState((prev) => (prev ? { ...prev, autopilot: pd.autopilot } : prev))
              }
            }).catch(() => {})
          }, 1200)
        }
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const { res, data } = await requestJson(suffix, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
          if (gate.current.disposed) return
          if (res.status === 409) {
            const msg = errText((data && data.error) || data)
            if (/revision|rev|冲突|其他窗口/i.test(msg)) {
              setConflict(true)
              setError('配置已在其他窗口修改：请先点击「刷新」同步后再试。')
            } else {
              setError(msg)
            }
            return
          }
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || data || ('HTTP ' + res.status)))
            return
          }
          if (data && typeof data === 'object') {
            if (data.csrfToken) gate.current.csrf = String(data.csrfToken)
            if (data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
            if (data.runtime) {
              gate.current.gen += 1
              setState((prev) => ({ ...(prev || {}), runtime: data.runtime, config: data.config || (prev && prev.config) }))
            }
          }
          setNotice((label || '操作') + (data && data.started ? '已开始后台执行，请查看下方进度' : '已完成'))
          gate.current.pending = false
          if (typeof onSuccess === 'function') onSuccess(data)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null }
          if (gate.current.writeCtl === ctl) {
            gate.current.pending = false
            gate.current.writeCtl = null
            if (gate.current.slowTimer) { clearTimeout(gate.current.slowTimer); gate.current.slowTimer = null }
            if (!gate.current.disposed) { setPending(''); setSlow(false) }
          }
        }
      }

      useEffect(() => {
        gate.current.disposed = false
        refresh()
        refreshMultiSlots()
        refreshBootStatus()
        const timer = setInterval(() => {
          if (!document.hidden && !gate.current.pending) refresh()
        }, 3000)
        const onVis = () => { if (!document.hidden && !gate.current.pending) refresh() }
        document.addEventListener('visibilitychange', onVis)
        return () => {
          gate.current.disposed = true
          clearInterval(timer)
          if (gate.current.slowTimer) clearTimeout(gate.current.slowTimer)
          if (gate.current.copyTimer) { clearTimeout(gate.current.copyTimer); gate.current.copyTimer = null }
          if (gate.current.readCtl) { try { gate.current.readCtl.abort() } catch {} }
          if (gate.current.writeCtl) { try { gate.current.writeCtl.abort() } catch {} }
          if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
          document.removeEventListener('visibilitychange', onVis)
        }
      }, [])

      function editSetting(key, val) {
        gate.current.dirtySettings = true
        if (!gate.current.dirtyKeys) gate.current.dirtyKeys = new Set()
        gate.current.dirtyKeys.add(key)
        setSettingsDirty(true)
        setSettings((prev) => ({ ...prev, [key]: val }))
      }
      function resetSettings() {
        gate.current.dirtySettings = false
        if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
        setSettingsDirty(false)
        setSettings(settingsFrom(c))
      }
      function saveSettings() {
        let patch
        try {
          const full = settingsPatch(settings)
          const dk = gate.current.dirtyKeys
          if (dk && dk.size > 0) {
            const keyMap = {
              frontPort: 'frontPort',
              lanAccess: 'lanAccess',
              lanNoAuth: 'lanNoAuth',
              apiToken: 'apiToken',
              clearToken: 'apiToken',
              displayName: 'displayName',
              dataRoot: 'dataRoot',
              updateCheck: 'updateCheck',
              updateMirror: 'updateMirror',
              agentTools: 'agentTools',
              flmExe: 'flmExe',
              llamaExe: 'llamaExe',
              strataExe: 'strataExe',
              deviceBinding: 'deviceBinding',
              lazyLoad: 'lazyLoad',
              tts: 'tts',
              scheduler: 'scheduler',
              media: 'media',
              workflow: 'workflow',
              download: 'download',
              hybrid: 'hybrid',
              computeBase: 'computeBase',
              preferredGpu: 'preferredGpu',
              advancedHardwareMode: 'advancedHardwareMode',
              autoStart: 'autoStart',
              preload: 'preload',
              idleSec: 'idleSec',
              maxConcurrent: 'maxConcurrent',
              routerMemoryMarginMB: 'routerMemoryMarginMB',
              modelsMax: 'modelsMax',
            }
            const allowedTop = new Set()
            dk.forEach((k) => {
              const top = keyMap[k] || k
              if (top) allowedTop.add(top)
            })
            patch = {}
            Object.entries(full).forEach(([k, v]) => {
              if (allowedTop.has(k)) patch[k] = v
            })
            if (Object.keys(patch).length === 0) {
              gate.current.dirtySettings = false
              if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
              setSettingsDirty(false)
              setNotice('没有需要保存的有效变更')
              return
            }
          } else {
            patch = full
          }
        } catch (e) {
          setError(errText(e))
          return
        }
        post('config', { patch }, '保存设置', () => {
          gate.current.dirtySettings = false
          if (gate.current.dirtyKeys) gate.current.dirtyKeys.clear()
          setSettingsDirty(false)
          refresh(true)
        })
      }

      function requestSwitch(id) {
        if (!id || id === currentBackend) return
        setPendingSwitch(id)
      }
      function confirmSwitch() {
        const target = pendingSwitch
        setPendingSwitch('')
        if (!target) return
        post('backend', { id: target, load: false }, '切换框架', () => { refresh(); refreshMultiSlots() })
      }
      function cancelSwitch() { setPendingSwitch('') }

      function startSelected() {
        if (busy || conflict || startBlockReason) return
        const target = currentBackend || (visibleModes[0] && visibleModes[0].id) || 'llamacpp-vulkan'
        const hasSlotsForTarget = Array.isArray(c.slots) && c.slots.some((sl) => sl && sl.backend === target)
        const pinnedModel = c.pinned && c.pinned[target]
        const body = { id: target, load: true }
        if (target !== 'amd-hybrid' && pinnedModel && !hasSlotsForTarget) body.model = pinnedModel
        post('backend', body, '启动推理', (data) => {
          const rtSlots = (data && data.runtime && Array.isArray(data.runtime.slots)) ? data.runtime.slots : []
          const readyIds = rtSlots.filter((sl) => sl && sl.ready === true && sl.id).map((sl) => sl.id)
          gate.current.overlay = readyIds.length ? { until: Date.now() + OVERLAY_MS, ids: readyIds } : null
          refresh(true)
          refreshMultiSlots()
        })
      }
      function stopRuntime() {
        gate.current.overlay = null
        post('runtime/stop', {}, '停止推理', () => { refresh(true); refreshMultiSlots() })
      }

      async function copyAddress(txt) {
        const val = String(txt || apiBase || '')
        if (!val) return
        try {
          const ok = await copyToClipboard(val)
          if (!ok) {
            if (!gate.current.disposed) setError('复制失败')
            return
          }
          if (!gate.current.disposed) {
            setCopied(true)
            setNotice('已复制接入地址：' + val)
            if (gate.current.copyTimer) clearTimeout(gate.current.copyTimer)
            gate.current.copyTimer = setTimeout(() => {
              gate.current.copyTimer = null
              if (!gate.current.disposed) setCopied(false)
            }, 1800)
          }
        } catch (e) { if (!gate.current.disposed) setError('复制失败：' + errText(e)) }
      }

      async function copyDiagReport() {
        const parts = []
        parts.push('=== dsh-npu 诊断报告 (' + VERSION + ') ===')
        if (diagnostics) parts.push('\n[Diagnostics]\n' + JSON.stringify(diagnostics, null, 2))
        if (logs && Array.isArray(logs.lines)) {
          parts.push('\n[Logs]\n' + logs.lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n'))
        }
        const text = parts.join('\n')
        if (!text.trim()) return
        try {
          const ok = await copyToClipboard(text)
          if (!gate.current.disposed) {
            if (ok) setNotice('已复制诊断报告到剪贴板')
            else setError('复制诊断报告失败')
          }
        } catch {
          if (!gate.current.disposed) setError('复制诊断报告失败')
        }
      }

      async function loadDetails() {
        const seq = (gate.current.diagSeq || 0) + 1
        gate.current.diagSeq = seq
        try {
          const [d, l] = await Promise.all([requestJson('diagnostics'), requestJson('logs?tail=120')])
          if (gate.current.disposed || gate.current.diagSeq !== seq) return
          if (d.res.ok && d.data) setDiagnostics(d.data)
          if (l.res.ok && l.data) setLogs(l.data)
        } catch (e) {
          if (!gate.current.disposed && gate.current.diagSeq === seq) setError(errText(e))
        }
      }

      function choicesForBackend(bid) {
        return choicesFor(s, bid).map((m) => ({
          value: modelKey(m),
          label: m.name || modelLeaf(m.file || m.id || modelKey(m)),
          backend: m.backend || '',
        }))
      }

      function runtimeVariantList(fam) {
        if (fam === 'strata') return [
          { id: 'strata-cuda', label: 'Strata CUDA', desc: 'NVIDIA 显卡' },
          { id: 'strata-hip', label: 'Strata HIP', desc: 'AMD 显卡' },
          { id: 'strata-sycl', label: 'Strata SYCL', desc: 'Intel Arc 显卡（实验）' },
        ]
        if (fam === 'sd-cpp') return [
          { id: 'sd-cpp-cuda', label: 'stable-diffusion.cpp CUDA', desc: 'NVIDIA 显卡（含 cudart）' },
          { id: 'sd-cpp-vulkan', label: 'stable-diffusion.cpp Vulkan', desc: 'AMD / Intel / NVIDIA 通用' },
          { id: 'sd-cpp-rocm', label: 'stable-diffusion.cpp ROCm', desc: 'AMD 显卡（HIP/ROCm）' },
          { id: 'sd-cpp-cpu', label: 'stable-diffusion.cpp CPU', desc: '纯 CPU（AVX2，无独显可用）' },
        ]
        const hubFw = s && s.hub && s.hub.frameworks && s.hub.frameworks[fam]
        if (hubFw && Array.isArray(hubFw.variants) && hubFw.variants.length) {
          return hubFw.variants.map((v) => ({ id: 'hub:' + fam + ':' + v.id, label: v.label, desc: v.desc }))
        }
        return [
          { id: 'llamacpp-cuda', label: 'llama.cpp CUDA', desc: 'NVIDIA 显卡' },
          { id: 'llamacpp-vulkan', label: 'llama.cpp Vulkan', desc: 'AMD / Intel / NVIDIA 通用' },
          { id: 'llamacpp-rocm', label: 'llama.cpp ROCm', desc: 'AMD 显卡' },
        ]
      }
      function openInstallPicker(family) {
        const list = runtimeVariantList(family)
        const base = String(c.computeBase || '').trim().toLowerCase()
        const wantSuffix = (family === 'strata' && base === 'rocm') ? 'hip' : base
        const preferred = wantSuffix ? list.find((v) => v && String(v.id || '').toLowerCase().endsWith('-' + wantSuffix)) : null
        setInstallPicker({ family, variant: (preferred || list[0]).id })
      }
      function installRuntime(id) {
        if (String(id).startsWith('hub:')) {
          const parts = String(id).split(':')
          const fwId = parts[1]
          const variant = parts.slice(2).join(':')
          post('hub/install', { id: fwId, variant }, '安装 ' + fwId, () => refresh())
        } else if (String(id).startsWith('strata')) {
          const installed = !!(backends && backends.strata && backends.strata.available)
          const route = installed ? 'strata/install-variant' : 'strata/install'
          post(route, { variant: id, async: true }, '安装 Strata', () => refresh(true))
        } else if (String(id).startsWith('sd-cpp')) {
          post('sd/install', { variant: id }, '安装 stable-diffusion.cpp', () => refresh(true))
        } else {
          post('runtime/download', { id, async: true }, '安装运行时', () => refresh(true))
        }
      }
      function confirmInstallPicker() {
        if (!installPicker) return
        const v = installPicker.variant
        setInstallPicker(null)
        installRuntime(v)
      }

      async function searchHub(q, filterOverride) {
        const kw = String(q || '').trim()
        const activeFilter = String(filterOverride !== undefined ? filterOverride : hubFilter).trim().toLowerCase()
        if (!kw) return
        const seq = (gate.current.hubSearchSeq || 0) + 1
        gate.current.hubSearchSeq = seq
        setHubSearching(true)
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const reqBody = { q: kw, filter: activeFilter || 'all' }
          const { res, data } = await requestJson('model/search', { method: 'POST', headers, body: JSON.stringify(reqBody) })
          if (gate.current.disposed || gate.current.hubSearchSeq !== seq) return
          if (res.ok && data) {
            if (data.mirror) setHubMirror(String(data.mirror))
            setHubResults(Array.isArray(data.items) ? data.items : (Array.isArray(data.models) ? data.models : []))
          } else setError(errText((data && data.error) || ('搜索失败 HTTP ' + res.status)))
        } catch (e) {
          if (!gate.current.disposed && gate.current.hubSearchSeq === seq) setError(errText(e))
        }
        finally { if (!gate.current.disposed && gate.current.hubSearchSeq === seq) setHubSearching(false) }
      }
      async function openHubRepo(repo) {
        const seq = (gate.current.hubRepoSeq || 0) + 1
        gate.current.hubRepoSeq = seq
        setHub({ open: true, repo, loading: true, files: [], error: '', offlineFallback: false, remoteError: '', pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '' })
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          const reqFilesBody = { repo }
          if (hubMirror) reqFilesBody.mirror = hubMirror
          const { res, data } = await requestJson('model/files', { method: 'POST', headers, body: JSON.stringify(reqFilesBody) })
          if (gate.current.disposed || gate.current.hubRepoSeq !== seq) return
          if (res.ok && data && data.ok !== false) {
            setHub({
              open: true, repo, loading: false,
              files: Array.isArray(data.files) ? data.files : [],
              mirror: String(data.mirror || hubMirror || ''),
              revision: String(data.revision || ''),
              skippedWeights: data.skippedWeights || null,
              error: '',
              offlineFallback: !!data.offlineFallback,
              remoteError: String(data.remoteError || ''),
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          } else {
            setHub({
              open: true, repo, loading: false, files: [],
              error: errText((data && data.error) || ('读取仓库文件失败 HTTP ' + res.status)),
              offlineFallback: false, remoteError: '',
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          }
        } catch (e) {
          if (!gate.current.disposed && gate.current.hubRepoSeq === seq) {
            setHub({
              open: true, repo, loading: false, files: [],
              error: errText(e),
              offlineFallback: false, remoteError: '',
              pleChoice: 'auto', includeMtp: true, mtpPath: '', includeVision: false, visionPath: '',
            })
          }
        }
      }
      async function hubDownload(file) {
        if (!hub.repo || !file || gate.current.hubDlBusy) return
        gate.current.hubDlBusy = true
        const repo = hub.repo
        const activeMirror = String(hub.mirror || hubMirror || '')
        const activeRevision = String(hub.revision || '')
        const fileName = file.path || file.name || file.label
        setHub({ open: false, repo: '', loading: false, files: [] })
        setNotice('已开始下载模型：' + (file.label || fileName))
        if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const body = { repo, file: fileName, async: true }
          if (activeMirror) body.mirror = activeMirror
          if (activeRevision) body.revision = activeRevision
          if (file.format === 'Strata' || file.format === 'ONNX') body.forceFormat = file.format
          if (Array.isArray(file.paths) && file.paths.length > 1) body.files = file.paths
          const { res, data } = await requestJson('model/download', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('下载失败 HTTP ' + res.status)))
          } else if (data && data.started) {
            setNotice('已在后台开始下载：' + (file.label || fileName))
          } else {
            setNotice('下载模型已完成')
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) {
            setError(errText(e))
            refresh(true)
          }
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      async function cancelDownload(pause) {
        if (gate.current.hubDlBusy) return
        gate.current.hubDlBusy = true
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const { res, data } = await requestJson('model/download/cancel', {
            method: 'POST',
            headers,
            body: JSON.stringify({ pause: !!pause }),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('操作失败 HTTP ' + res.status)))
          } else {
            setNotice((pause ? '暂停下载' : '取消下载') + '已完成')
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      async function resumeDownload(dl) {
        if (!dl || gate.current.hubDlBusy) return
        const files = Array.isArray(dl.files) && dl.files.length ? dl.files : []
        const firstFile = files[0] || dl.filePath || dl.file || ''
        if (!firstFile && !dl.url) {
          setError('缺少下载文件信息，无法自动续传，请重新选择模型下载')
          return
        }
        gate.current.hubDlBusy = true
        if (gate.current.hubDlCtl) { try { gate.current.hubDlCtl.abort() } catch {} }
        const ctl = new AbortController()
        gate.current.hubDlCtl = ctl
        try {
          const headers = { 'content-type': 'application/json' }
          if (gate.current.csrf) headers['x-dsh-npu-csrf'] = gate.current.csrf
          if (gate.current.rev) headers['x-dsh-npu-base-rev'] = gate.current.rev
          const body = { async: true }
          if (dl.repo) body.repo = dl.repo
          if (dl.url && !dl.repo) body.url = dl.url
          if (firstFile) body.file = firstFile
          if (files.length > 1) body.files = files
          const { res, data } = await requestJson('model/download', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: ctl.signal,
          })
          if (gate.current.disposed) return
          if (data && data.rev != null && data.rev !== '') gate.current.rev = String(data.rev)
          if (!res.ok || (data && data.ok === false)) {
            setError(errText((data && data.error) || ('继续下载失败 HTTP ' + res.status)))
          } else {
            setNotice('已继续下载：' + (dl.file || firstFile))
          }
          refresh(true)
        } catch (e) {
          if (e && e.name === 'AbortError') return
          if (!gate.current.disposed) setError(errText(e))
        } finally {
          gate.current.hubDlBusy = false
          if (gate.current.hubDlCtl === ctl) gate.current.hubDlCtl = null
        }
      }
      function hubClose() {
        gate.current.hubRepoSeq = (gate.current.hubRepoSeq || 0) + 1
        setHub({ open: false, repo: '', loading: false, files: [] })
      }
      function hubBack() { hubClose() }

      function confirmBootAction() {
        if (!bootDlg) return
        if (bootDlg.step === 'disable') {
          post('boot/disable', {}, '关闭开机自启动', () => { setBootDlg(null); refreshBootStatus() })
        } else if (bootDlg.step === 'arm') {
          post('boot/arm', {}, '准备开启自启动', (d) => setBootDlg({ step: 'confirm', token: d && d.token }))
        } else {
          post('boot/enable', { token: bootDlg.token }, '开启开机自启动', () => { setBootDlg(null); refreshBootStatus() })
        }
      }

      const startBlockReason = !state ? '正在读取状态' : ''
      const stopBlockReason = ''
      const [wfDraft, setWfDraft] = useState({ prompt: '', kind: 'video', aspect: '16:9', shotCount: 4, bgmPath: '', bgmVolume: '0.18', refAudio: '' })
      const [selectedWfId, setSelectedWfId] = useState('')
      const tabIconOf = (id2) => ({ start: 'gauge', studio: 'wand', models: 'layers', settings: 'sliders', diag: 'pulse' }[id2] || 'spark')
      const navBadge = (id2) => {
        if (id2 === 'models') {
          const dl = (s && s.download && !s.download.runtime)
            ? s.download
            : ((backends && backends.download && !backends.download.runtime) ? backends.download : null)
          if (dl && dl.state === 'paused') return '暂停'
          if (dl && dl.state === 'running') {
            const pct = Number(dl.total) > 0 ? Math.min(100, Math.round((Number(dl.got || 0) / Number(dl.total)) * 100)) : null
            return pct != null ? (pct + '%') : '下载中'
          }
          if (slots.length) return String(slots.length)
        }
        if (id2 === 'diag' && health.bad.length) return String(health.bad.length)
        return ''
      }

      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        const onKey = (e) => {
          if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 's') {
            if (tab === 'settings' && settingsDirty && !busy && !conflict) {
              e.preventDefault()
              saveSettings()
            }
            return
          }
          if (e.key === 'Escape') {
            if (hub.open) { hubClose(); return }
            if (installPicker) { setInstallPicker(null); return }
            if (pendingSwitch) { cancelSwitch(); return }
            if (bootDlg) { setBootDlg(null); return }
            const wizPhysGpus = extractPhysGpus(health, backends)
            const isTrueFirstRun = !!(state && !c.computeBase && !c.backendPref && !(Array.isArray(c.slots) && c.slots.length) && wizPhysGpus.length && !baseWizardDismissed)
            if (isTrueFirstRun || (modals && (modals.addSlot || modals.args || modals.tasks || modals.idle || modals.rename || modals.slotBackend || modals.baseWizard))) {
              if ((modals && modals.baseWizard) || isTrueFirstRun) setBaseWizardDismissed(true)
              setModals({ addSlot: null, args: null, tasks: null, idle: null, rename: null, slotBackend: null, baseWizard: false })
              return
            }
            if (confirming) { setConfirming(''); return }
          }
        }
        window.addEventListener('keydown', onKey)
        return () => { if (typeof window.removeEventListener === 'function') window.removeEventListener('keydown', onKey) }
      }, [tab, settingsDirty, busy, conflict, settings, modals, hub.open, installPicker, pendingSwitch, bootDlg, confirming, state, c.computeBase, c.backendPref, c.slots, health, backends, baseWizardDismissed])
      const tabKey = (e, idx) => {
        let target = null
        if (e.key === 'ArrowRight') target = TABS[(idx + 1) % TABS.length]
        else if (e.key === 'ArrowLeft') target = TABS[(idx - 1 + TABS.length) % TABS.length]
        else if (e.key === 'Home') target = TABS[0]
        else if (e.key === 'End') target = TABS[TABS.length - 1]
        if (!target) return
        e.preventDefault()
        setTab(target.id)
        if (typeof document !== 'undefined') {
          const el = document.getElementById('dnp-tab-' + target.id)
          if (el && typeof el.focus === 'function') el.focus()
        }
      }

      const sharedCtx = {
        state, view, c, rt, s, slots, slotReadyCount, busy, conflict, pending, error,
        setError, setNotice,
        startBlockReason, stopBlockReason, visibleModes, currentBackend,
        startSelected, stopRuntime, refresh, refreshMultiSlots, requestSwitch,
        post, postQuiet, absorb, setModals, modals, multiSlots, taskCatalog,
        runtimeCategory, setRuntimeCategory,
        goto: (id) => { if (id) setTab(id) },
        apiBase, copyAddress, copyDiagReport, confirming, setConfirming, inference,
        modelPane, setModelPane, allModels, hubQuery, setHubQuery, hubFilter, setHubFilter, hubMirror, hubResults,
        localModelQuery, setLocalModelQuery, localModelFilter, setLocalModelFilter,
        logQuery, setLogQuery, logOnlyWarnErr, setLogOnlyWarnErr,
        hubSearching, searchHub, openHubRepo, updates, installRuntime,
        openInstallPicker, backends, strataUpdate: s.strataUpdate || null, autoTune: s.autoTune || null, tts: s.tts || null,
        settingsPane, setSettingsPane, settings, setSettings, editSetting, settingsDirty,
        saveSettings, resetSettings, bootStatus, setBootDlg,
        health, loadDetails, diagnostics, logs,
        choicesForBackend, pendingSwitch, confirmSwitch, cancelSwitch,
        installPicker, setInstallPicker, confirmInstallPicker, runtimeVariantList,
        hub, setHub, openHubRepo, hubDownload, resumeDownload, cancelDownload, hubBack, hubClose, bootDlg, confirmBootAction,
        wfDraft, setWfDraft, selectedWfId, setSelectedWfId,
        baseWizardDismissed, setBaseWizardDismissed,
      }

      return h('div', { className: 'nui-page dnp-v2', 'data-testid': 'dnp-page', 'aria-busy': pending ? 'true' : undefined },
        h('div', { className: 'hc-shell' },
          // PRTS 工业遥测状态条
          h('div', { className: 'hc-sys-strip', 'aria-hidden': 'true' },
            h('div', { className: 'hc-sys-strip-l' },
              h('span', { className: 'hc-sys-tag nui-mono' }, 'PRTS // DSH-NPU'),
              h('span', { className: 'hc-sys-hazard' }),
              h('span', { className: 'hc-sys-meta nui-mono' }, 'HEARTHCORE-04 · v' + VERSION)),
            h('div', { className: 'hc-sys-strip-r nui-mono' },
              h('span', { className: 'hc-sys-state' + (view.live ? ' is-live' : view.tone === 'err' ? ' is-err' : '') },
                view.live ? 'SYS.NOMINAL' : (view.tone === 'err' ? 'SYS.FAULT' : 'SYS.STANDBY')))),

          // 顶部一体式指挥栏
          h('header', { className: 'hc-topbar' },
            h('div', { className: 'hc-brand' },
              h('div', { className: 'hc-brand-badge' + (view.live ? ' is-live' : ''), 'aria-hidden': 'true' }, h(ChipIcon)),
              h('div', { className: 'hc-brand-meta' },
                h('div', { className: 'hc-brand-row' },
                  h('h1', { className: 'hc-brand-title' }, c.displayName || '燧心 · 本地推理'),
                  h('span', { className: 'hc-ver-chip' }, 'v' + VERSION)),
                h('span', { className: 'hc-brand-sub' }, 'dsh-npu // PRTS 本地 AI 推理指挥舱'))),
            h('div', { className: 'hc-topbar-right' },
              apiBase ? h('div', { className: 'hc-addr-chip', 'data-testid': 'dnp-api-url' },
                h(StatusDot, { tone: view.live ? 'ok' : 'idle', live: view.live }),
                h('code', null, apiBase),
                h(Btn, {
                  icon: copied ? 'check' : 'copy', iconOnly: true, kind: copied ? 'ok' : 'ghost', small: true,
                  title: copied ? '已复制' : '复制 OpenAI Base URL',
                  'data-testid': 'dnp-copy-api',
                  onClick: () => copyAddress(apiBase),
                })) : null,
              h(Pill, { tone: view.tone || 'idle', dot: true, 'data-testid': 'dnp-top-pill' },
                h('span', { 'data-testid': 'dnp-top-text' }, view.text)))),

          // 编号分段工业页签栏
          h('div', { className: 'hc-nav-bar' },
            h('nav', {
              className: 'hc-tabs', role: 'tablist', 'aria-label': '本地推理面板页签',
              onKeyDown: (e) => tabKey(e, TABS.findIndex((t2) => t2.id === tab)),
            },
            TABS.map((t2, idx) => h('button', {
              key: t2.id, type: 'button', role: 'tab', id: 'dnp-tab-' + t2.id, className: 'hc-tab',
              'aria-selected': tab === t2.id, 'aria-controls': 'dnp-panel-' + t2.id,
              tabIndex: tab === t2.id ? 0 : -1, 'data-testid': 'dnp-tab-' + t2.id,
              onClick: () => setTab(t2.id),
            },
            h('span', { className: 'hc-tab-num nui-mono', 'aria-hidden': 'true' }, String(idx + 1).padStart(2, '0')),
            h('span', { className: 'hc-tab-ico', 'aria-hidden': 'true' }, h(Icon, { name: tabIconOf(t2.id), size: 14 })),
            h('span', null, t2.label),
            navBadge(t2.id) ? h('span', { className: 'hc-tab-badge', 'data-warn': t2.id === 'diag' ? '1' : undefined, 'data-testid': 'dnp-tab-badge-' + t2.id }, navBadge(t2.id)) : null)))),

          // 全局提示横幅
          reconnecting && !readError ? h(Banner, { tone: 'warn', title: '连接暂时中断', testid: 'dnp-reconnecting' }, '正在自动重连本地推理服务…') : null,
          readError ? h(Banner, { tone: 'err', title: '读不到最新状态', testid: 'dnp-read-error' }, readError) : null,
          error ? h(Banner, { tone: 'err', title: '操作未完成', testid: 'dnp-error' }, error) : null,
          conflict ? h(Banner, { tone: 'err', title: '配置冲突（409）', testid: 'dnp-conflict', actions: h(Btn, { label: '立即刷新', kind: 'secondary', small: true, onClick: () => refresh(true) }) }, '配置已在其他窗口修改：请先刷新后再保存。') : null,
          pending ? h(Banner, { tone: slow ? 'warn' : 'info', title: pending + '中…', testid: 'dnp-notice' }, slow ? '首次加载大模型通常需要 60–90 秒，请勿重复点击。' : '正在与本地推理引擎通信…') : null,

          // 4 个主视图
          h('div', { id: 'dnp-panel-start', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'start', 'data-testid': 'dnp-panel-start' }, tab === 'start' ? renderOverviewView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-studio', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'studio', 'data-testid': 'dnp-panel-studio' }, tab === 'studio' ? renderStudioView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-models', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'models', 'data-testid': 'dnp-panel-models' }, tab === 'models' ? renderModelsView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-settings', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'settings', 'data-testid': 'dnp-panel-settings' }, tab === 'settings' ? renderSettingsView(sharedCtx) : null),
          h('div', { id: 'dnp-panel-diag', role: 'tabpanel', className: 'hc-view', hidden: tab !== 'diag', 'data-testid': 'dnp-panel-diag' }, tab === 'diag' ? renderDiagView(sharedCtx) : null)),

        h(Toast, { text: notice, onClose: () => setNotice('') }),
        renderV4Modals(sharedCtx))
    }

    /* -------------------------------------------------------- mounting --- */
    function ensureStyle() {
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      style.textContent = css
    }
    function makeErrorBoundary(Comp) {
      if (!React || typeof React.Component !== 'function') return Comp
      return class PanelErrorBoundary extends React.Component {
        constructor(props) { super(props); this.state = { err: null } }
        static getDerivedStateFromError(err) { return { err } }
        componentDidCatch(err) { try { console.error('[dsh-npu]', err) } catch {} }
        render() {
          if (this.state && this.state.err) {
            return h('div', { className: 'nui-page', style: { padding: 24 } },
              h('div', { className: 'hc-banner is-err', role: 'alert' },
                h('div', { className: 'hc-banner-body' },
                  h('div', { className: 'hc-banner-title' }, '面板渲染异常'),
                  h('div', { className: 'hc-banner-text' }, String((this.state.err && this.state.err.message) || this.state.err)),
                  h('div', { style: { marginTop: 10 } },
                    h('button', { type: 'button', className: 'hc-btn is-secondary is-sm', onClick: () => this.setState({ err: null }) }, '重新加载')))))
          }
          return h(Comp, this.props)
        }
      }
    }
    const SafePanelBody = makeErrorBoundary(PanelBody)
    function apply(ctx) {
      ensureStyle()
      const registerAll = () => {
        const stopPanel = ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({ ctx }) }, SafePanelBody)
        let stopEntry
        try {
          stopEntry = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 43, label: () => 'NPU' }, NpuSidebarGlyph)
        } catch (e) { stopPanel(); throw e }
        return () => { try { stopEntry() } finally { stopPanel() } }
      }
      const registerTrailing = () => {
        try {
          const stop = ctx.slots.register({ name: 'sidebar.panellist.trailing', id: PANEL_ID, order: 43 }, NpuSidebarTrailing)
          return () => { try { stop() } catch {} }
        } catch { return () => {} }
      }
      ctx.effect(() => {
        const stopMain = typeof ctx.slots.inject === 'function'
          ? ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', registerAll))
          : registerAll()
        const stopTrail = typeof ctx.slots.inject === 'function'
          ? ctx.slots.inject('sidebar.panellist.trailing', registerTrailing)
          : registerTrailing()
        return () => {
          try { stopTrail() } finally { stopMain() }
        }
      }, 'dsh-npu: 推理管理面板')
    }
    return { apply, inject: ['slots', 'layout'], name: 'dsh-npu', version: VERSION, theme: 'auto' }

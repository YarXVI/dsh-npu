    const LOAD_POLL_MS = 2000
    const LOAD_ACTIVE_POLL_MS = 400
    /**
     * 1.9.113：这七个 token 名**在宿主里根本不存在**，全部吃 fallback 裸色 ——
     * 侧边栏负载圆环因此不随深浅色变化（暗色下也是同一套亮色）。
     *
     * 实测（从 app.asar 抽出的 token 全集里逐个查 `--名字:` 的定义体）：
     *   --dsw-alias-text-3      ✗ 不存在（asar 里连出现都没有）
     *   --dsw-alias-brand       ✗ 不存在（只有 brand-primary / -invert / -text）
     *   --dsw-alias-danger      ✗ 不存在
     *   --dsw-alias-warning     ✗ 不存在
     *   --dsw-alias-success     ✗ 不存在
     *   --dsw-alias-info        ✗ 不存在
     *   --dsw-alias-state-warning-primary ✗ 不存在（正确的是 warn，不是 warning）
     *
     * 换成宿主真实存在的语义 token，语义保持原样：
     *   灰   → --dsw-alias-label-tertiary      （neutral-bluish-600）
     *   紫   → --dsw-alias-brand-primary       （品牌主色）
     *   红   → --dsw-alias-state-error-primary （red-600）
     *   琥珀 → --dsw-alias-state-warn-primary  （amber-500）
     *   绿   → --dsw-alias-state-success-primary（green-500）
     *   蓝   → --dsw-alias-state-business-primary（deepseek-500）
     *
     * fallback 保留原值：宿主没注入 token 的极端情况下颜色与修前一致，不引入新变量。
     */
    function loadTone(load) {
      if (!load || load.available === false) return { key: 'unknown', color: 'var(--dsw-alias-label-tertiary, #8a8f98)' }
      if (!load.running) return { key: 'idle', color: 'var(--dsw-alias-label-tertiary, #8a8f98)' }
      if (load.util == null) return { key: 'npu', color: 'var(--dsw-alias-brand-primary, #6a5cf5)' }
      if (load.util > 90) return { key: 'hot', color: 'var(--dsw-alias-state-error-primary, #e5484d)' }
      if (load.util > 70) return { key: 'high', color: 'var(--dsw-alias-state-warn-primary, #f5a524)' }
      if (load.util > 35) return { key: 'mid', color: 'var(--dsw-alias-state-success-primary, #30a46c)' }
      return { key: 'low', color: 'var(--dsw-alias-state-business-primary, #3b82f6)' }
    }
    /**
     * 圆环负载图。
     *
     * 尺寸只有 18px，所以：半径 6.4、线宽 2.2、留 1.8px 内圈。
     * `pct == null` 时画一段 25% 的弧并整体旋转（无百分比的「在跑」态）。
     */
    function glyphStateOf(load) {
      if (!load || load.available === false) return 'unknown'
      const cm = load.currentModel && typeof load.currentModel === 'object' ? load.currentModel : null
      const cmState = cm ? String(cm.state || '') : ''
      if (cmState === 'loading') return 'loading'
      if (cmState === 'busy') return 'busy'
      if (!load.running) return 'idle'
      if (Number(load.busy) > 0) return 'busy'
      return 'ready'
    }
    function loadStrengthOf(load, pct) {
      if (pct != null) return Math.max(0, Math.min(1, pct / 100))
      const b = Number(load && load.busy) || 0
      if (b > 0) return Math.max(0.25, Math.min(0.9, 0.3 + b * 0.15))
      return 0
    }
    /**
     * 1.9.135: inference phase from /load (prefill vs decode).
     * Accepts the /load snapshot or a single slot/currentModel object.
     */
    function phaseOf(src) {
      const cm = src && typeof src === 'object'
        ? ((src.currentModel && typeof src.currentModel === 'object') ? src.currentModel : src)
        : null
      const raw = cm && cm.phase ? String(cm.phase) : ''
      const phase = (raw === 'prefill' || raw === 'thinking' || raw === 'decode' || raw === 'working') ? raw : ''
      const loadingMs = Math.max(0, Number(cm && cm.loadingMs) || 0)
      return {
        phase,
        ms: Math.max(0, Number(cm && cm.phaseMs) || loadingMs || 0),
        tps: Math.max(0, Number(cm && cm.tps) || 0),
        tokens: Math.max(0, Number(cm && cm.tokens) || 0),
      }
    }
    function formatDur(ms) {
      const s = Math.max(0, Number(ms) || 0) / 1000
      if (s < 60) return (s < 10 ? s.toFixed(1) : String(Math.round(s))) + 's'
      const m = Math.floor(s / 60)
      return m + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's'
    }
    function LoadRing({ load, size }) {
      const s = size || 18
      const pct = load && typeof load.util === 'number' ? Math.max(0, Math.min(100, load.util)) : null
      const tone = loadTone(load)
      const state = glyphStateOf(load)
      const r = 6.4
      const c = 2 * Math.PI * r
      const strength = loadStrengthOf(load, pct)
      const ph = phaseOf(load)
      const brand = 'var(--dsw-alias-brand-primary, #6a5cf5)'
      const dim = 'var(--dsw-alias-label-tertiary, #8a8f98)'
      const okc = 'var(--dsw-alias-state-success-primary, #30a46c)'
      const warn = 'var(--dsw-alias-state-warn-primary, #f5a524)'
      const biz = 'var(--dsw-alias-state-business-primary, #3b82f6)'
      const loading = state === 'loading'
      const busy = state === 'busy'
      const ready = state === 'ready'
      // 1.9.135: busy splits into prefill (prompt processing), thinking (reasoning), and decode (token generation)
      const prefill = busy && ph.phase === 'prefill'
      const thinking = busy && ph.phase === 'thinking'
      const decode = busy && ph.phase === 'decode'
      const violet = 'var(--dsw-alias-brand-primary, #8b5cf6)'
      const decodeColor = ph.tps >= 25 ? okc : (ph.tps >= 10 ? biz : warn)
      const stroke = loading ? brand : (prefill ? warn : (thinking ? violet : (decode ? decodeColor : (busy ? tone.color : (ready ? okc : dim)))))
      const spinning = loading || prefill || (busy && !decode && !thinking && pct == null)
      const spinDur = loading ? '.85s' : (prefill ? '1.1s' : '1.5s')
      let arcFrac = 0
      if (loading) arcFrac = 0.3
      else if (prefill) arcFrac = 0.32
      else if (thinking || decode) arcFrac = Math.max(0.18, Math.min(0.95, (ph.tps || 0) / 50))
      else if (busy) arcFrac = pct == null ? 0.3 : Math.max(0.06, pct / 100)
      const dash = c * arcFrac
      const pulseStrength = (thinking || decode) ? Math.max(0.25, Math.min(1, (ph.tps || 0) / 45)) : strength
      const haloDur = (busy ? Math.max(0.55, 1.85 - 1.15 * pulseStrength) : 2.4).toFixed(2) + 's'
      const halo = (busy || ready)
        ? h('circle', {
          cx: 9, cy: 9, r: 7.6, fill: 'none', stroke: stroke, strokeWidth: 1.1,
          className: 'dnp-ring-halo',
          style: { animation: 'dnp-ring-pulse ' + haloDur + ' ease-in-out infinite' },
        })
        : null
      return h('svg', {
        width: s, height: s, viewBox: '0 0 18 18', fill: 'none',
        'aria-hidden': 'true',
        'data-testid': 'dnp-load-ring',
        'data-load': tone.key,
        'data-state': state,
        'data-phase': ph.phase,
        'data-pct': pct == null ? '' : String(Math.round(pct)),
        style: spinning ? { animation: 'dnp-load-spin ' + spinDur + ' linear infinite', transformOrigin: '50% 50%' } : undefined,
      },
        halo,
        h('circle', { cx: 9, cy: 9, r, stroke: 'currentColor', strokeOpacity: .2, strokeWidth: 2.2 }),
        arcFrac > 0 ? h('circle', {
          cx: 9, cy: 9, r,
          stroke: stroke, strokeWidth: 2.2, strokeLinecap: 'round',
          strokeDasharray: dash + ' ' + (c - dash),
          transform: 'rotate(-90 9 9)',
          style: { transition: 'stroke-dasharray .6s ease, stroke .4s ease' },
        }) : null,
        h('circle', {
          cx: 9, cy: 9, r: 1.9,
          fill: (busy || loading || ready) ? stroke : 'none',
          fillOpacity: loading ? .85 : 1,
          stroke: (busy || loading || ready) ? 'none' : 'currentColor',
          strokeOpacity: .4, strokeWidth: 1.2,
          className: busy ? 'dnp-ring-core' : undefined,
          style: busy ? { animation: 'dnp-ring-pulse ' + haloDur + ' ease-in-out infinite' } : undefined,
        }))
    }
    const MODEL_BRAND_EXACT = {
      deepseek: 'DeepSeek',
      mistral: 'Mistral',
      mixtral: 'Mixtral',
      kimi: 'Kimi',
      minimax: 'MiniMax',
      wemm: 'WeMM',
      surya: 'Surya',
      index: 'Index',
      bge: 'BGE',
      m3e: 'M3E',
      jina: 'Jina',
      nomic: 'Nomic',
      whisper: 'Whisper',
      sensevoice: 'SenseVoice',
      hy: 'HY',
      ocr: 'OCR',
      vl: 'VL',
      moe: 'MoE',
      it: 'IT',
      omni: 'Omni',
      embedding: 'Embedding',
      embed: 'Embed',
      translate: 'Translate',
      coder: 'Coder',
      instruct: 'Instruct',
      thinking: 'Thinking',
      distill: 'Distill',
      preview: 'Preview',
      mini: 'Mini',
      pro: 'Pro',
      max: 'Max',
      turbo: 'Turbo',
      nano: 'Nano',
      plus: 'Plus',
      flash: 'Flash',
    }
    const MODEL_BRAND_PREFIX = [
      [/^qwen(\d*(?:\.\d+)?)$/, 'Qwen'],
      [/^llama(\d*(?:\.\d+)?)$/, 'Llama'],
      [/^gemma(\d*(?:\.\d+)?)$/, 'Gemma'],
      [/^phi(\d*(?:\.\d+)?)$/, 'Phi'],
      [/^yi(\d*(?:\.\d+)?)$/, 'Yi'],
      [/^glm(\d*(?:\.\d+)?)$/, 'GLM'],
      [/^internlm(\d*)$/, 'InternLM'],
      [/^internvl(\d*)$/, 'InternVL'],
      [/^baichuan(\d*)$/, 'Baichuan'],
      [/^lfm(\d*(?:\.\d+)?)$/, 'LFM'],
      [/^mt(\d*)$/, 'MT'],
    ]
    const QUANT_TOKEN_RE = /^(?:i?q\d+(?:[_-][a-z0-9]+)*|f16|f32|bf16|fp16|fp8|int4|int8|mxfp4|gguf)$/i
    function formatModelToken(tok) {
      const low = tok.toLowerCase()
      if (MODEL_BRAND_EXACT[low]) return MODEL_BRAND_EXACT[low]
      for (const [re, label] of MODEL_BRAND_PREFIX) {
        const m = re.exec(low)
        if (m) return label + m[1]
      }
      const pm = /^(\d+(?:\.\d+)?)(b|m)$/.exec(low)
      if (pm) return pm[1] + pm[2].toUpperCase()
      const am = /^a(\d+(?:\.\d+)?)(b|m)$/.exec(low)
      if (am) return 'A' + am[1] + am[2].toUpperCase()
      const vm = /^v(\d+(?:\.\d+)?)$/.exec(low)
      if (vm) return 'V' + vm[1]
      const rm = /^r(\d+)$/.exec(low)
      if (rm) return 'R' + rm[1]
      if (/^[a-z]+$/.test(tok)) return tok[0].toUpperCase() + tok.slice(1)
      return tok
    }
    function compactModelLabel(name) {
      let stem = String(name || '').trim()
      stem = stem.split(/[\\/]/).pop() || stem
      stem = stem.replace(/\.gguf$/i, '')
      stem = stem.replace(/\s*[·•]\s*(?:balanced|fast|quality|max|low|high|standard|custom).*$/i, '')
      stem = stem.replace(/\.(?:i?q\d+[a-z0-9_]*|f16|f32|bf16|fp16|fp8|int4|int8|mxfp4)$/i, '')
      const rawTokens = stem.split(/[-_\s]+/).filter(Boolean)
      while (rawTokens.length > 1) {
        const last = rawTokens[rawTokens.length - 1]
        const prev = rawTokens[rawTokens.length - 2]
        if (QUANT_TOKEN_RE.test(last)) {
          rawTokens.pop()
          continue
        }
        if (/^(?:k|s|m|l|xs|xl|0|1)$/i.test(last) && /^(?:i?q\d+|k)$/i.test(prev)) {
          rawTokens.pop()
          continue
        }
        break
      }
      let out = rawTokens.map(formatModelToken).join(' ').trim()
      if (out.length > 22) out = out.slice(0, 21) + '…'
      return out || '模型'
    }
    function currentModelOf(load) {
      if (!load || typeof load !== 'object') return null
      if (load.currentModel && typeof load.currentModel === 'object') return load.currentModel
      const list = Array.isArray(load.slots) ? load.slots : []
      if (!list.length) return null
      const busy = list.find((s) => Number(s.busy) > 0)
      const loading = list.find((s) => s.starting || s.loadState === 'loading')
      const ready = list.find((s) => s.ready || s.loadState === 'loaded')
      const s = busy || loading || ready || list[0]
      if (!s) return null
      const state = busy ? 'busy' : (loading ? 'loading' : (ready ? 'ready' : 'idle'))
      return { name: s.name || s.model || s.id || '', state, busy: Number(s.busy) || 0 }
    }
    function NpuSidebarTrailing(props) {
      const load = useLoad()
      const cm = currentModelOf(load)
      if (!cm) return null
      const state = String(cm.state || 'idle')
      const tone = loadTone(load)
      const ph = phaseOf(cm)
      const pct = load && typeof load.util === 'number' ? Math.max(0, Math.min(100, load.util)) : null
      const name = compactModelLabel(cm.name || '')
      const full = String(cm.name || '').trim()
      const wide = !!(props && props.wide)
      const busy = state === 'busy'
      const prefill = busy && ph.phase === 'prefill'
      const thinking = busy && ph.phase === 'thinking'
      const decode = busy && ph.phase === 'decode'
      const busyText = prefill
        ? ('预填充 ' + formatDur(ph.ms))
        : (thinking
          ? ('思考中' + (ph.tps > 0 ? ' ' + Math.round(ph.tps) + ' tok/s' : '') + (ph.tokens > 0 ? ' · ' + ph.tokens + ' tok' : ''))
          : (decode
            ? ('生成' + (ph.tps > 0 ? ' ' + Math.round(ph.tps) + ' tok/s' : '') + (ph.tokens > 0 ? ' · ' + ph.tokens + ' tok' : ''))
            : (pct != null ? '推理中 ' + Math.round(pct) + '%' : '推理中')))
      const stateText = state === 'loading' ? '装填中' : (busy ? busyText : (state === 'ready' ? '就绪' : '未加载'))
      const title = (full || name) + ' · ' + stateText
      if (!wide) {
        return h('span', {
          className: 'dnp-side-dot-rail', 'data-state': state, 'data-phase': ph.phase || undefined,
          'data-testid': 'dnp-sidebar-trail-dot', title, 'aria-hidden': 'true',
        })
      }
      const busyFill = pct != null ? Math.round(pct) : Math.round(Math.max(20, Math.min(90, 25 + (Number(load && load.busy) || 0) * 18)))
      const fillPct = (thinking || decode) ? Math.round(Math.max(10, Math.min(100, (ph.tps || 0) / 50 * 100))) : busyFill
      const tag = state === 'loading' ? (ph.ms > 0 ? ('装填 ' + formatDur(ph.ms)) : '装填中')
        : (busy
          ? (prefill ? ('预填充 ' + formatDur(ph.ms))
            : (thinking ? (ph.tps > 0 ? ('思考 ' + Math.round(ph.tps) + ' tok/s') : '思考中')
              : (decode ? (ph.tps > 0 ? ('生成 ' + Math.round(ph.tps) + ' tok/s') : '生成中') : (pct != null ? Math.round(pct) + '%' : '推理中'))))
          : (state === 'idle' ? '未加载' : ''))
      const active = state === 'loading' || busy
      return h('span', {
        className: 'dnp-side-tail', 'data-state': state,
        'data-phase': ph.phase || undefined,
        'data-heat': (busy && !ph.phase) ? tone.key : undefined,
        'data-testid': 'dnp-sidebar-trailing', title,
      },
        h('span', { className: 'dnp-side-dot', 'aria-hidden': 'true' }),
        active ? null : h('span', { className: 'dnp-side-name' }, name),
        tag ? h('span', { className: 'dnp-side-tag' }, tag) : null,
        (state === 'loading' || prefill)
          ? h('span', { className: 'dnp-side-bar is-indeterminate', 'aria-hidden': 'true' }, h('i', null))
          : (busy ? h('span', { className: 'dnp-side-bar', 'aria-hidden': 'true' }, h('i', { style: { width: fillPct + '%' } })) : null))
    }
    /**
     * 负载读取 hook：**独立于面板的 3 秒轮询**。
     *
     * 侧边栏是常驻渲染的，即使面板从没打开过，这个 hook 也在跑；
     * 因此这里刻意做到最省：
     *   - 2 秒一次（后端也有 2s 缓存，双保险）
     *   - 页面隐藏时不请求（沿用面板 visibilitychange 的做法）
     *   - 请求失败静默（负载显示坏掉不该弹错误）
     */
    /**
     * 1.9.114：负载采样从「每个消费者各起一个轮询」改成**单例存储**。
     *
     * 起因：启动页新增的实时遥测一开始直接调 useLoad()，于是面板树里多了
     * 一个 setInterval + 一个 visibilitychange 监听 —— 面板自己的 3 秒轮询被顶掉，
     * 「页面隐藏不轮询」那条回归当场变红。
     *
     * 现在的分工：
     *   - 侧边栏图标（useLoad）**主动**订阅：第一个订阅者起轮询，最后一个退订者收；
     *   - 面板遥测（useLoadPassive）**被动**订阅：只读已有数据，不起轮询、不注册监听。
     *
     * 侧边栏入口是常驻注册的（见 apply()），所以轮询一定有人在跑；
     * 万一宿主没渲染侧边栏，面板会如实显示「遥测未启动」，而不是自己偷偷再起一个。
     *
     * 注意声明顺序：loadStore 故意写在两个 hook **之后**。
     * useLoad 只在渲染期被调用，那时模块早已初始化完，不存在暂时性死区问题；
     * 而 load-monitor 的回归是按「useLoad 声明 → 侧边栏图标声明」这一段源码
     * 来断言隐藏时暂停轮询，存储必须落在这一段里才验得到。
     * （这段注释里不能出现那两个声明的原文，否则 indexOf 会先命中注释。）
     */

    /** 主动订阅（侧边栏用）：负责起轮询。 */
    function useLoad() {
      const [load, setLoad] = useState(() => loadStore.get())
      useEffect(() => loadStore.subscribe(setLoad, true), [])
      return load
    }

    /** 被动订阅（面板用）：只读存储，绝不自己起轮询或注册监听。 */
    function useLoadPassive() {
      const [, bump] = useState(0)
      useEffect(() => loadStore.subscribe(() => bump((n) => n + 1), false), [])
      return loadStore.get()
    }

    const loadStore = (() => {
      let value = null
      let seriesMap = {}
      let selectedGpuId = ''
      let started = false
      let timer = null
      let intervalMs = LOAD_POLL_MS
      let busy = false
      const subs = new Set()
      /** 第六轮 R6-UI-05：只有 own=true 的主动订阅者控制轮询/监听的启停；被动订阅不参与计数 */
      let owners = 0
      const isActive = (d) => {
        if (!d || typeof d !== 'object') return false
        if (d.currentModel && (d.currentModel.state === 'loading' || d.currentModel.state === 'busy')) return true
        if (Array.isArray(d.slots) && d.slots.some((s) => s && (s.state === 'loading' || s.state === 'busy' || s.starting || Number(s.busy) > 0))) return true
        return false
      }
      const setDelay = (nextDelay) => {
        if (!started || nextDelay === intervalMs) return
        intervalMs = nextDelay
        if (timer) { clearInterval(timer); timer = null }
        timer = setInterval(tick, intervalMs)
      }
      const tick = async () => {
        // owner 全部卸载后，即便残留的定时器回调被误触发也不再发请求
        if (!started || busy || document.hidden) return
        busy = true
        try {
          const r = await fetch(ROUTE + '/load', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          if (!r.ok) return
          const d = await r.json()
          if (d && d.ok !== false) {
            value = d
            const nextMap = { ...seriesMap }
            const pushPoint = (key, pt) => {
              const arr = (nextMap[key] || []).concat([pt])
              nextMap[key] = arr.length > TELE_CAP ? arr.slice(arr.length - TELE_CAP) : arr
            }
            const busyN = Number(d.busy) || 0
            const idleSample = d.source === 'idle'
            pushPoint('__default__', {
              util: idleSample ? null : numOrNull(d.util),
              vram: numOrNull(d.vramPct),
              temp: numOrNull(d.tempC),
              power: numOrNull(d.powerW),
              busy: busyN,
            })
            const gpus = normalizeGpuList(d.gpus)
            gpus.forEach((g) => {
              pushPoint(g.id, {
                util: numOrNull(g.util),
                vram: numOrNull(g.vramPct),
                temp: numOrNull(g.tempC),
                power: numOrNull(g.powerW),
                busy: busyN,
              })
            })
            seriesMap = nextMap
            setDelay(isActive(d) ? LOAD_ACTIVE_POLL_MS : LOAD_POLL_MS)
            Array.from(subs).forEach((fn) => { try { fn(d) } catch { /* 单个订阅者出错不影响其它 */ } })
          }
        } catch { /* 静默：负载不可用不影响使用 */ } finally { busy = false }
      }
      const onVis = () => { if (!document.hidden) tick() }
      return {
        get: () => value,
        getSeries: () => seriesMap,
        getSelectedGpuId: () => selectedGpuId,
        setSelectedGpuId: (id) => { selectedGpuId = String(id || '') },
        isRunning: () => started,
        /**
         * @param {(load:object)=>void} fn
         * @param {boolean} own  true = 允许由这个订阅者负责起/停轮询；false = 只读
         */
        subscribe(fn, own) {
          subs.add(fn)
          if (own) {
            owners += 1
            if (!started) {
              started = true
              intervalMs = LOAD_POLL_MS
              tick()
              timer = setInterval(tick, intervalMs)
              document.addEventListener('visibilitychange', onVis)
            }
          }
          return () => {
            subs.delete(fn)
            if (own) {
              owners = Math.max(0, owners - 1)
              if (owners === 0 && started) {
                started = false
                if (timer) { clearInterval(timer); timer = null }
                document.removeEventListener('visibilitychange', onVis)
              }
            }
          }
        },
      }
    })()
    /** 侧边栏图标：NPU 面板的入口 glyph，随负载变化 */
    function NpuSidebarGlyph(props) {
      const load = useLoad()
      return h(LoadRing, { load, size: (props && props.size) || 18 })
    }

    /* ------------------------------------- 实时遥测控制台（1.9.114） ----- */
    /**
     * 1.9.114：把后端早就算好、却只喂给侧边栏 18px 圆环的实时负载真正用起来 ——
     * 启动页顶部一整块「实时遥测」（瓦片 + 拓扑 + 曲线）。
     *
     * 三条硬约束，改之前先想清楚：
     *
     *   ① **颜色只用宿主 --dsw-* token**。深浅色由宿主的 ui-theme 偏好决定
     *      （默认就是 system，随本机系统走），面板不介入、也不自己存主题状态。
     *
     *   ② **曲线用内联 SVG，不用 canvas**。SVG 的 stroke 能直接写 var(--dsw-*)；
     *      canvas 必须先把 token 解析成 rgb 才画得出，那就得读 computedStyle，
     *      而面板测试工装的 document 替身没有这个 API —— 渲染会直接炸。
     *
     *   ③ **绝不编数字**。AMD NPU 没有公开利用率接口，后端如实给 util: null；
     *      这时显示「—」并写明原因，而不是画一条假的 0% 让人以为卡住了。
     */
    const TELE_CAP = 60
    const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
    /** 阈值分档：>hi 判红，>mid 判琥珀，其余判绿。空值一律中性（不猜）。 */
    const band = (v, hi, mid) => (v == null ? '' : v > hi ? 'fail' : v > mid ? 'warn' : 'ok')
    const LOAD_SOURCE_TEXT = {
      idle: '空闲',
      'busy-only': 'NPU 无公开利用率接口',
      'nvidia-smi': 'nvidia-smi',
      'gpu-counter': 'Windows GPU 计数器',
      'multi-gpu': '多卡实时采集',
    }

    function normalizeGpuList(raw) {
      if (!Array.isArray(raw) || !raw.length) return []
      const seen = new Set()
      return raw.map((g, i) => {
        if (!g) return null
        let uid = String(g.id || ('gpu-' + (g.index != null ? g.index : i)))
        if (seen.has(uid)) uid = uid + '-dup-' + i
        seen.add(uid)
        return uid === g.id ? g : { ...g, id: uid }
      }).filter(Boolean)
    }

    function useLoadSeriesMap() {
      return loadStore.getSeries()
    }

    /** 瓦片里的迷你趋势线。点数不足两个就不画；线条用 non-scaling-stroke 防止被拉粗。 */
    function Sparkline({ values, tone }) {
      const pts = (values || []).filter((v) => v != null)
      if (pts.length < 2) return null
      const W = 200
      const H = 26
      const max = Math.max.apply(null, pts)
      const min = Math.min.apply(null, pts)
      const span = (max - min) || 1
      const coords = pts.map((v, i) => [
        (i / (pts.length - 1)) * W,
        H - 3 - ((v - min) / span) * (H - 6),
      ])
      const d = coords.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
      const areaD = d + ' L' + W + ' ' + H + ' L0 ' + H + ' Z'
      return h('svg', { className: 'dnp-spark', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
        h('path', { className: 'dnp-spark-area', 'data-tone': tone || '', d: areaD }),
        h('path', { className: 'dnp-spark-line', 'data-tone': tone || '', vectorEffect: 'non-scaling-stroke', d }))
    }

    function TeleTile({ label, value, unit, note, tone, values, testid }) {
      const empty = value == null
      return h('div', { className: 'dnp-tile' + (empty ? ' is-empty-tile' : ''), 'data-tone': tone || '', 'data-testid': testid },
        h('div', { className: 'dnp-tile-head' },
          h('div', { className: 'dnp-tile-label' }, label),
          h('span', { className: 'dnp-tile-pip', 'data-tone': tone || '', 'aria-hidden': 'true' })),
        h('div', { className: 'dnp-tile-top' },
          h('span', { className: 'dnp-tile-val' + (empty ? ' is-empty' : '') }, empty ? '—' : value),
          empty ? null : h('span', { className: 'dnp-tile-unit' }, unit)),
        note ? h('div', { className: 'dnp-tile-note', title: note }, note) : null,
        h(Sparkline, { values: values || [], tone }))
    }

    /**
     * 实时曲线：利用率 + 显存两条线（带半透明面积填充与最新采样点脉动信标）。
     * X 轴定长 60 点，最新点永远贴右边。
     * 中间出现 null（NPU 无数据）时**断开**，不把缺口连成一条误导性的斜线。
     */
    function TeleChart({ series }) {
      const W = 900
      const H = 132
      const PAD = 10
      const n = series.length
      const xAt = (i) => W - ((n - 1 - i) / (TELE_CAP - 1)) * W
      const yAt = (v) => H - PAD - (Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2)
      const runs = (key) => {
        const out = []
        let cur = []
        series.forEach((s, i) => {
          const v = s[key]
          if (v == null) { if (cur.length) { out.push(cur); cur = [] } return }
          cur.push([xAt(i), yAt(v)])
        })
        if (cur.length) out.push(cur)
        return out
      }
      const pathOf = (pts) => pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
      const areaOf = (pts) => {
        const baseY = (H - PAD).toFixed(1)
        return pathOf(pts)
          + ' L' + pts[pts.length - 1][0].toFixed(1) + ' ' + baseY
          + ' L' + pts[0][0].toFixed(1) + ' ' + baseY + ' Z'
      }
      const grid = [0, 25, 50, 75, 100].map((g) => h('line', {
        key: 'g' + g, className: 'dnp-chart-grid', x1: 0, x2: W, y1: yAt(g), y2: yAt(g),
        vectorEffect: 'non-scaling-stroke',
      }))
      const lines = []
      const areas = []
      const dots = []
      ;[['util', 'is-util'], ['vram', 'is-vram']].forEach(([key, cls]) => {
        const keyRuns = runs(key)
        keyRuns.forEach((pts, k) => {
          if (pts.length < 2) return
          areas.push(h('path', { key: 'a-' + cls + '-' + k, className: 'dnp-chart-area ' + cls, d: areaOf(pts) }))
          lines.push(h('path', { key: cls + '-' + k, className: 'dnp-chart-line ' + cls, vectorEffect: 'non-scaling-stroke', d: pathOf(pts) }))
        })
        if (keyRuns.length) {
          const lastRun = keyRuns[keyRuns.length - 1]
          const lastPt = lastRun[lastRun.length - 1]
          const leftPct = Math.max(0, Math.min(100, (lastPt[0] / W) * 100))
          const topPct = Math.max(0, Math.min(100, (lastPt[1] / H) * 100))
          dots.push(h('span', { key: 'dot-' + key, className: 'dnp-chart-dot ' + cls, style: { left: leftPct.toFixed(2) + '%', top: topPct.toFixed(2) + '%' }, 'aria-hidden': 'true' }))
        }
      })
      return h('div', { className: 'dnp-chart-wrap' },
        h('div', { className: 'dnp-chart-yaxis', 'aria-hidden': 'true' },
          h('span', null, '100%'),
          h('span', null, '50%'),
          h('span', null, '0%')),
        h('div', { className: 'dnp-chart-stage' },
          h('svg', {
            className: 'dnp-chart', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none',
            role: 'img', 'aria-label': '最近 ' + n + ' 次采样的利用率与显存曲线',
          },
          h('defs', null,
            h('linearGradient', { id: 'dnp-grad-util', x1: '0', y1: '0', x2: '0', y2: '1' },
              h('stop', { offset: '0%', className: 'dnp-grad-stop-util-top' }),
              h('stop', { offset: '100%', className: 'dnp-grad-stop-zero' })),
            h('linearGradient', { id: 'dnp-grad-vram', x1: '0', y1: '0', x2: '0', y2: '1' },
              h('stop', { offset: '0%', className: 'dnp-grad-stop-vram-top' }),
              h('stop', { offset: '100%', className: 'dnp-grad-stop-zero' }))),
          grid, areas, lines),
          dots))
    }

    /** 拓扑：硬件 → 推理引擎（软件） → 模型槽位 → OpenAI 端点。实时区分硬件/软件/模型/端点状态与故障定位。 */
    function FlowRail({ nodes, live, summary }) {
      const linkStateOf = (a, b) => {
        if ((a && a.state === 'fail') || (b && b.state === 'fail')) return 'fail'
        if ((a && a.state === 'warn') || (b && b.state === 'warn')) return 'warn'
        if (live && a && b && (a.state === 'live' || b.state === 'live')) return 'live'
        if ((a && (a.state === 'ready' || a.state === 'live')) && (b && (b.state === 'ready' || b.state === 'live'))) return 'ready'
        return 'idle'
      }
      const out = []
      nodes.forEach((nd, i) => {
        if (i) {
          const ls = linkStateOf(nodes[i - 1], nd)
          out.push(h('span', {
            key: 'lk' + i,
            className: 'dnp-flow-link is-' + ls,
            'data-state': ls,
            'aria-hidden': 'true',
          },
          h('span', { className: 'dnp-flow-track' },
            h('i', { className: 'dnp-flow-beam' }),
            h('i', { className: 'dnp-flow-beam is-delay' })),
          ls === 'fail'
            ? h('span', { className: 'dnp-flow-fault', title: '链路中断' }, h(Icon, { name: 'close', size: 9 }))
            : h('span', { className: 'dnp-flow-arrow' }, h(Icon, { name: 'chevron', size: 11 }))))
        }
        const st = nd.state || (nd.on ? 'live' : 'idle')
        const clickable = typeof nd.onClick === 'function'
        const Tag = clickable ? 'button' : 'div'
        out.push(h(Tag, {
          key: 'nd' + i,
          type: clickable ? 'button' : undefined,
          className: 'dnp-flow-node is-' + st + (nd.on ? ' is-on' : '') + (clickable ? ' is-clickable' : ''),
          'data-state': st,
          'data-layer': nd.layerKey || '',
          'data-tone': nd.tone || '',
          'data-testid': nd.testid || undefined,
          title: nd.title || '',
          onClick: clickable ? nd.onClick : undefined,
        },
        h('div', { className: 'dnp-flow-top' },
          h('span', { className: 'dnp-flow-layer' },
            h('span', { className: 'dnp-flow-ico', 'aria-hidden': 'true' },
              h(Icon, { name: nd.icon || 'chip', size: 12 })),
            h('span', { className: 'dnp-flow-tag' }, nd.layer || '')),
          h('span', { className: 'dnp-flow-badge' },
            h('span', { className: 'dnp-flow-led', 'aria-hidden': 'true' }),
            nd.badge || '')),
        h('div', { className: 'dnp-flow-copy' },
          h('span', { className: 'dnp-flow-name' }, nd.label),
          h('span', { className: 'dnp-flow-sub' }, nd.sub))))
      })
      return h('div', { className: 'dnp-flow-wrap', 'data-testid': 'dnp-flow' },
        summary
          ? h('div', { className: 'dnp-flow-bar' },
            h('div', { className: 'dnp-flow-bar-left' },
              h('span', { className: 'dnp-flow-title' }, '实时链路诊断'),
              h('span', { className: 'dnp-flow-verdict is-' + (summary.tone || 'ready'), 'data-testid': 'dnp-flow-verdict' },
                h('span', { className: 'dnp-flow-verdict-dot', 'aria-hidden': 'true' }),
                summary.text)),
            summary.actionLabel && typeof summary.onAction === 'function'
              ? h('button', { type: 'button', className: 'dnp-flow-action', onClick: summary.onAction },
                summary.actionLabel,
                h(Icon, { name: 'chevron', size: 11 }))
              : h('span', { className: 'dnp-flow-legend' }, '硬件 · 软件 · 模型 · 端点'))
          : null,
        h('div', { className: 'dnp-flow' + (live ? ' is-live' : '') }, out))
    }

    /**
     * 3.0：英雄区左侧的实时负载仪表环（带外圈呼吸轨道与弹簧过渡弧）。
     * 数据与侧边栏同源（useLoadPassive 单例轮询）；拿不到指标时显示「—」，不画假的 0。
     */
    function HeroGauge({ view }) {
      const load = useLoadPassive()
      const util = load ? numOrNull(load.util) : null
      const vram = load ? numOrNull(load.vramPct) : null
      const value = util != null ? util : vram
      const label = util != null ? 'GPU' : vram != null ? 'VRAM' : 'LOAD'
      const hasVal = value != null
      const pct = hasVal ? Math.max(0, Math.min(100, value)) : 0
      const R = 42
      const C = Math.round(2 * Math.PI * R * 10) / 10
      const live = !!(view && (view.live || view.key === 'starting' || view.key === 'switching'))
      const tone = view && (view.tone === 'err' || view.tone === 'fail') ? 'fail'
        : hasVal && value > 90 ? 'fail'
          : hasVal && value > 70 ? 'warn'
            : live ? 'ok' : ''
      return h('div', { className: 'dnp-gauge' + (live ? ' is-live' : '') + (hasVal ? '' : ' is-empty'), 'data-testid': 'dnp-hero-gauge', 'data-tone': tone },
        h('svg', { viewBox: '0 0 104 104', 'aria-hidden': 'true' },
          h('circle', { className: 'orbit', cx: 52, cy: 52, r: 48 }),
          h('circle', { className: 'track', cx: 52, cy: 52, r: R }),
          hasVal ? h('circle', {
            className: 'arc', cx: 52, cy: 52, r: R,
            strokeDasharray: C,
            strokeDashoffset: C - (C * pct) / 100,
          }) : null),
        h('div', { className: 'dnp-gauge-center' },
          h('div', { className: 'dnp-gauge-num' }, hasVal ? String(Math.round(value)) : '—'),
          h('div', { className: 'dnp-gauge-unit' }, label + (hasVal ? ' %' : ''))))
    }

    /**
     * 3.0 首屏右侧实时遥测 HUD 卡片：大号仪表环 + 2×2 实时微指标格。
     * 只用 useLoadPassive() 做被动订阅，绝不自起轮询器；无数据时如实显示「—」。
     */
    function HeroHud({ view }) {
      const load = useLoadPassive()
      const vram = load ? numOrNull(load.vramPct) : null
      const temp = load ? numOrNull(load.tempC) : null
      const power = load ? numOrNull(load.powerW) : null
      const busyN = load ? (Number(load.busy) || 0) : null
      const live = !!(view && (view.live || view.key === 'starting' || view.key === 'switching'))
      const hudCell = (label, val, unit, tone) => h('div', { className: 'dnp-hud-cell', 'data-tone': tone || '' },
        h('span', { className: 'dnp-hud-cell-label' }, label),
        h('span', { className: 'dnp-hud-cell-val' + (val == null ? ' is-empty' : '') },
          val == null ? '—' : val,
          val != null && unit ? h('small', { className: 'dnp-hud-cell-unit' }, unit) : null))
      return h('aside', { className: 'hc-hud' + (live ? ' is-live' : ''), 'data-testid': 'dnp-hero-hud', 'aria-label': '实时硬件负载' },
        h('div', { className: 'hc-hud-head' },
          h('span', { className: 'hc-hud-title' }, '实时负载'),
          h(Pill, { tone: live ? 'ok' : 'neutral' }, live ? 'LIVE' : 'STANDBY')),
        h('div', { className: 'dnp-hud-gauge-wrap' }, h(HeroGauge, { view })),
        h('div', { className: 'dnp-hud-grid' },
          hudCell('显存', vram == null ? null : String(Math.round(vram)), '%', band(vram, 92, 80)),
          hudCell('温度', temp == null ? null : String(Math.round(temp)), '°C', band(temp, 85, 75)),
          hudCell('功耗', power == null ? null : String(Math.round(power)), 'W', ''),
          hudCell('并发', busyN == null ? null : String(busyN), '', busyN ? 'info' : '')))
    }
    function ConsoleCard({ view, slots, c, rt, backendId, embedded, scheduler, health, backends, conflict, goto }) {
      const load = useLoadPassive()
      const seriesMap = useLoadSeriesMap(load)
      const [selectedGpuId, setSelectedGpuIdState] = useState(() => loadStore.getSelectedGpuId())
      const setSelectedGpuId = (id) => {
        loadStore.setSelectedGpuId(id)
        setSelectedGpuIdState(id)
      }
      const rawGpuList = normalizeGpuList(load && load.gpus)
      const telePhysGpus = extractPhysGpus(health, backends)
      const rawComputeBase = String((c && c.computeBase) || '').trim().toLowerCase()
      const curBeLower = String(backendId || (c && c.backendPref) || '').trim().toLowerCase()
      const inferredBase = curBeLower.endsWith('-cuda') ? 'cuda'
        : ((curBeLower.endsWith('-rocm') || curBeLower.endsWith('-hip')) ? 'rocm'
          : (curBeLower.endsWith('-vulkan') ? 'vulkan'
            : (curBeLower.endsWith('-sycl') ? 'sycl' : '')))
      const effectiveBase = /^(vulkan|cuda|rocm)$/.test(rawComputeBase) ? rawComputeBase : inferredBase
      const prefGpuRaw = String((c && c.preferredGpu) || '').trim().toLowerCase()
      let gpuList = rawGpuList
      if (/^(vulkan|cuda|rocm)$/.test(effectiveBase)) {
        gpuList = gpuList.filter((g) => {
          if (!g) return false
          const matched = telePhysGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return evaluateGpuCompatibility(matched || g, effectiveBase, backends, telePhysGpus).compatible === true
        })
      } else if (effectiveBase === 'sycl') {
        gpuList = gpuList.filter((g) => {
          if (!g) return false
          const matched = telePhysGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return String((matched || g).vendor || '').toLowerCase() === 'intel'
        })
      }
      if (prefGpuRaw === 'cpu') {
        gpuList = []
      } else if (/^\d+(?:,\d+)*$/.test(prefGpuRaw)) {
        const allowIdx = new Set(prefGpuRaw.split(',').map((x) => x.trim()).filter(Boolean))
        gpuList = gpuList.filter((g) => g && (g.index == null || allowIdx.has(String(g.index))))
      }
      const activeGpu = gpuList.length
        ? (gpuList.find((g) => g.id === selectedGpuId) || gpuList.find((g) => g.source === 'nvidia-smi') || gpuList[0])
        : null
      const metric = activeGpu || load || null
      const series = (activeGpu && seriesMap[activeGpu.id]) ? seriesMap[activeGpu.id] : (seriesMap.__default__ || [])
      const npuOnly = !!(load && load.source === 'busy-only')
      const isIdleSample = !!(load && load.source === 'idle')
      const util = (!activeGpu && isIdleSample) ? null : (metric ? numOrNull(metric.util) : null)
      const vram = metric ? numOrNull(metric.vramPct) : null
      const temp = metric ? numOrNull(metric.tempC) : null
      const power = metric ? numOrNull(metric.powerW) : null
      const busyN = load ? (Number(load.busy) || 0) : null
      const noMetric = !!(load && load.available === false)
      const srcKey = activeGpu ? activeGpu.source : (load && load.source)
      const srcText = !load
        ? (loadStore.isRunning() ? '正在读取…' : '遥测未启动（侧边栏入口未渲染）')
        : noMetric ? (load.note || '当前框架没有可读的指标')
          : (LOAD_SOURCE_TEXT[srcKey] || srcKey || '未知来源')

      // 按真实数据源与显卡品牌给出准确的空值说明（区分空闲省电 / Windows 计数器 / NPU / 驱动未上报）
      const missingNote = (kind) => {
        if (!load) return '等待采样'
        if (isIdleSample) return '待机省电未采样'
        if (npuOnly) return 'NPU 无公开接口'
        if (srcKey === 'gpu-counter') {
          if (kind === 'vram') return '计数器未返回显存'
          if (kind === 'temp') return 'Windows 计数器不提供'
          if (kind === 'power') return 'Windows 计数器不提供'
        }
        if (srcKey === 'nvidia-smi') return '该显卡驱动未上报'
        return '当前设备未提供'
      }

      // 温层共享内存池（RAM Pool）指标，与统一分层运行池同源
      const budgets = scheduler && scheduler.budgets
      const pool = scheduler && scheduler.pool
      const ramTotalMB = budgets ? (Number(budgets.totalRamMB) || 0) : 0
      const ramFreeMB = budgets ? (Number(budgets.freeRamMB) || 0) : 0
      const ramUsedMB = ramTotalMB > 0 ? Math.max(0, ramTotalMB - ramFreeMB) : 0
      const warmUsedMB = pool && pool.warmUsedMB != null ? (Number(pool.warmUsedMB) || 0) : (budgets ? ramUsedMB : null)
      const warmBudgetMB = pool && Number(pool.warmBudgetMB) > 0
        ? Number(pool.warmBudgetMB)
        : (budgets && Number(budgets.ramBudgetMB) > 0 ? Number(budgets.ramBudgetMB) : (ramTotalMB > 0 ? ramTotalMB : null))
      const ramPct = (warmUsedMB != null && warmBudgetMB > 0)
        ? Math.min(100, Math.round((warmUsedMB / warmBudgetMB) * 1000) / 10)
        : null
      const ramHistRef = useRef([])
      if (ramPct != null) {
        const prev = ramHistRef.current
        if (!prev.length || prev[prev.length - 1] !== ramPct || prev.length < 2) {
          ramHistRef.current = prev.concat([ramPct]).slice(-TELE_CAP)
        }
      }
      const fmtRam = (mb) => {
        const n = Number(mb)
        if (!Number.isFinite(n) || n < 0) return '—'
        return n >= 1024 ? ((n / 1024).toFixed(1) + ' GB') : (Math.round(n) + ' MB')
      }

      const col = (key) => series.map((s) => s[key])
      const running = view.key === 'running' || view.key === 'warm'
      const paused = c && c.runtimeEnabled === false
      const loaded = slots.filter((x) => x && x.ready).length
      const loadingCount = slots.filter((x) => x && (x.starting || slotLoadState(x) === 'loading')).length
      const mode = modeOf(backendId)
      const port = rt.front
        ? rt.front.replace(/^https?:\/\//, '').replace(/\/v1$/, '')
        : (c.runtimePort || c.actualPort || '—')

      // 四段实时链路诊断：硬件层 → 软件/引擎层 → 模型槽位 → OpenAI 端点
      const hItems = (health && Array.isArray(health.items)) ? health.items : []
      const hById = (id) => hItems.find((x) => x && x.id === id)
      const isFailItem = (it) => !!(it && (it.state === 'fail' || it.state === 'err'))
      const isWarnItem = (it) => !!(it && it.state === 'warn')
      const errSlots = slots.filter((x) => x && !x.ready && x.lastError && x.lastError.message)
      const oomSlot = errSlots.find((x) => Number(x.lastError.status) === 507 || /out of memory|\boom\b|cuda.*alloc|hip.*alloc|vulkan.*memory|显存不足/i.test(String(x.lastError.message || '')))
      const depSlot = errSlots.find((x) => !/tokenizer/i.test(String(x.lastError.message || '')) && /\bdll\b|cublas|cudart|rocblas|vulkan-1|not found|找不到/i.test(String(x.lastError.message || '')))
      const physGpus = extractPhysGpus(health, backends)
      const schedGpus = (scheduler && Array.isArray(scheduler.gpus)) ? scheduler.gpus : []
      const hwTag = resolveModelDeviceTag({
        backend: backendId,
        preferredGpu: c && c.preferredGpu,
        computeBase: c && c.computeBase,
        gpus: physGpus.length ? physGpus : schedGpus,
        physGpus,
        backends,
      })
      const hwLabel = (hwTag && hwTag.text) || (mode ? mode.device : '算力设备')
      const needNpu = backendId === 'flm' || backendId === 'amd-hybrid'
      const gpuHealth = hById('gpu')
      const npuHealth = hById('npu')
      const devHealth = hById('device')
      const hwFail = isFailItem(devHealth) ? devHealth : (needNpu && isFailItem(npuHealth) ? npuHealth : (isFailItem(gpuHealth) ? gpuHealth : null))
      const hwWarn = isWarnItem(devHealth) ? devHealth : (needNpu && isWarnItem(npuHealth) ? npuHealth : (isWarnItem(gpuHealth) ? gpuHealth : null))
      let hwState = running ? 'live' : 'ready'
      let hwBadge = running ? '运行中' : '正常'
      let hwSub = running
        ? ([util != null ? ('负载 ' + Math.round(util) + '%') : '', temp != null ? (Math.round(temp) + '°C') : ''].filter(Boolean).join(' · ') || '算力正常')
        : '设备与驱动就绪'
      if (oomSlot) {
        hwState = 'fail'; hwBadge = '显存不足'; hwSub = '显存分配失败 (OOM)'
      } else if (hwFail) {
        hwState = 'fail'; hwBadge = '硬件异常'; hwSub = hwFail.detail || '硬件探测异常'
      } else if (temp != null && temp > 85) {
        hwState = 'warn'; hwBadge = '高温告警'; hwSub = Math.round(temp) + '°C · 温度偏高'
      } else if (vram != null && vram > 92) {
        hwState = 'warn'; hwBadge = '显存吃紧'; hwSub = '显存 ' + Math.round(vram) + '% 接近上限'
      } else if (hwWarn) {
        hwState = 'warn'; hwBadge = '硬件提示'; hwSub = hwWarn.detail || '硬件状态待检查'
      }

      const bkList = (backends && Array.isArray(backends.list)) ? backends.list : []
      const bkEntry = bkList.find((b) => b && b.id === backendId)
      const bkMissing = !!(backendId && bkEntry && bkEntry.installed === false)
      const rtHealth = hById('runtime')
      const flmHealth = hById('flm')
      const hyHealth = hById('hybrid')
      const dataHealth = hById('dataRoot')
      const jobHealth = hById('job')
      const swFail = (backendId === 'flm' && isFailItem(flmHealth)) ? flmHealth : (isFailItem(dataHealth) ? dataHealth : (isFailItem(rtHealth) ? rtHealth : (isFailItem(jobHealth) ? jobHealth : null)))
      const swWarn = (backendId === 'flm' && isWarnItem(flmHealth)) ? flmHealth : ((backendId === 'amd-hybrid' && isWarnItem(hyHealth)) ? hyHealth : (isWarnItem(rtHealth) ? rtHealth : null))
      let swState = running ? 'live' : 'ready'
      let swBadge = running ? '运行中' : '就绪'
      let swSub = running ? (busyN > 0 ? ('推理中 · ' + busyN + ' 并发') : '引擎进程在线') : '按需调度待命'
      if (depSlot) {
        swState = 'fail'; swBadge = '缺依赖'; swSub = '缺少运行库或 DLL 组件'
      } else if (bkMissing) {
        swState = 'fail'; swBadge = '未安装'; swSub = (mode ? mode.short : backendId) + ' 运行时未安装'
      } else if (swFail) {
        swState = 'fail'; swBadge = '软件异常'; swSub = swFail.detail || '运行时环境异常'
      } else if (view.key === 'error' && !oomSlot) {
        swState = 'fail'; swBadge = '运行异常'; swSub = '最近一次推理进程报错'
      } else if (paused) {
        swState = 'warn'; swBadge = '已暂停'; swSub = '按需自动拉起已关闭'
      } else if (view.key === 'switching' || view.key === 'starting' || view.key === 'stopping') {
        swState = 'warn'
        swBadge = view.key === 'switching' ? '切换中' : (view.key === 'stopping' ? '停止中' : '启动中')
        swSub = '正在调度引擎进程'
      } else if (swWarn) {
        swState = 'warn'; swBadge = '软件提示'; swSub = swWarn.detail || '运行时待检查'
      }

      const modHealth = hById('models')
      let mdState = loaded > 0 ? 'live' : 'ready'
      let mdBadge = loaded > 0 ? '已加载' : '待命'
      let mdSub = loaded > 0 ? (loaded + ' / ' + slots.length + ' 运行中') : (slots.length + ' 个按需待命')
      if (errSlots.length > 0) {
        mdState = 'fail'; mdBadge = '加载失败'; mdSub = errSlots.length + ' 个模型加载异常'
      } else if (!slots.length) {
        mdState = 'warn'; mdBadge = '未挂载'; mdSub = '尚未挂载本地模型'
      } else if (loadingCount > 0) {
        mdState = 'warn'; mdBadge = '加载中'; mdSub = '正在载入 ' + loadingCount + ' 个模型'
      } else if (isWarnItem(modHealth)) {
        mdState = 'warn'; mdBadge = '文件缺失'; mdSub = modHealth.detail || '部分槽位模型缺失'
      }

      const portHealth = hById('port')
      const panelHealth = hById('panel')
      const epFail = isFailItem(portHealth) ? portHealth : (isFailItem(panelHealth) ? panelHealth : null)
      const epWarn = isWarnItem(portHealth) ? portHealth : null
      let epState = running ? 'live' : 'ready'
      let epBadge = busyN > 0 ? '处理中' : (running ? '在线' : '就绪')
      let epSub = busyN > 0 ? (busyN + ' 并发 · ' + port) : String(port)
      if (conflict) {
        epState = 'fail'; epBadge = '配置冲突'; epSub = '409 冲突，请刷新状态'
      } else if (epFail) {
        epState = 'fail'; epBadge = '端点异常'; epSub = epFail.detail || '端口或面板路由异常'
      } else if (paused) {
        epState = 'warn'; epBadge = '已暂停'; epSub = '暂停自动拉起 · ' + port
      } else if (epWarn) {
        epState = 'warn'; epBadge = '端口提示'; epSub = epWarn.detail || String(port)
      }

      const hwNode = {
        testid: 'dnp-flow-hw',
        layerKey: 'hw', layer: '硬件', icon: 'chip',
        label: hwLabel, sub: hwSub, state: hwState, badge: hwBadge,
        on: hwState === 'live', title: '硬件层：' + hwLabel + ' · ' + hwSub,
        onClick: (hwState === 'fail' || hwState === 'warn') && goto ? () => goto('diag') : null,
      }
      const swNode = {
        testid: 'dnp-flow-sw',
        layerKey: 'sw', layer: '软件', icon: 'cpu',
        label: mode ? (mode.short + ' 引擎') : '推理引擎', sub: swSub, state: swState, badge: swBadge,
        on: swState === 'live', title: '软件/引擎层：' + (mode ? mode.label : String(backendId || '')) + ' · ' + swSub,
        onClick: (swState === 'fail' || swState === 'warn') && goto ? () => goto(bkMissing ? 'models' : 'diag') : null,
      }
      const mdNode = {
        testid: 'dnp-flow-model',
        layerKey: 'model', layer: '模型', icon: 'layers',
        label: '模型槽位', sub: mdSub, state: mdState, badge: mdBadge,
        on: mdState === 'live', title: '模型层：' + mdSub,
        onClick: (mdState === 'fail' || mdState === 'warn') && goto ? () => goto(mdState === 'fail' ? 'diag' : 'models') : null,
      }
      const epNode = {
        testid: 'dnp-flow-api',
        layerKey: 'api', layer: '端点', icon: 'network',
        label: 'OpenAI 端点', sub: epSub, state: epState, badge: epBadge,
        on: epState === 'live', title: '服务端点：' + epSub,
        onClick: (epState === 'fail' || epState === 'warn') && goto ? () => goto('diag') : null,
      }
      const flowNodes = [hwNode, swNode, mdNode, epNode]
      const failNode = flowNodes.find((n) => n.state === 'fail')
      const warnNode = flowNodes.find((n) => n.state === 'warn')
      const flowSummary = failNode
        ? {
          tone: 'fail',
          text: (failNode.layerKey === 'hw' ? '硬件问题：' : failNode.layerKey === 'sw' ? '软件问题：' : (failNode.layer + '异常：')) + failNode.sub,
          actionLabel: (failNode.layerKey === 'sw' && bkMissing) ? '去安装引擎' : '查看诊断',
          onAction: goto ? () => goto((failNode.layerKey === 'sw' && bkMissing) ? 'models' : 'diag') : null,
        }
        : warnNode
          ? {
            tone: 'warn',
            text: (warnNode.layerKey === 'hw' ? '硬件提示：' : warnNode.layerKey === 'sw' ? '软件提示：' : (warnNode.layer + '提示：')) + warnNode.sub,
            actionLabel: goto ? '查看详情' : null,
            onAction: goto ? () => goto(warnNode.layerKey === 'model' ? 'models' : 'diag') : null,
          }
          : (busyN > 0
            ? { tone: 'live', text: '全链路畅通 · 正在处理 ' + busyN + ' 个推理请求' }
            : (running
              ? { tone: 'live', text: '全链路正常 · 硬件与软件运行中' }
              : { tone: 'ready', text: '全链路正常 · 硬件与软件按需就绪' }))

      const gpuStrip = gpuList.length >= 2
        ? h('div', { className: 'dnp-gpu-strip', 'data-testid': 'dnp-gpu-strip', role: 'tablist', 'aria-label': '显卡切换' },
          gpuList.map((g) => {
            const isAct = activeGpu && activeGpu.id === g.id
            const u = numOrNull(g.util)
            const v = numOrNull(g.vramPct)
            return h('button', {
              key: g.id, type: 'button', role: 'tab', 'aria-selected': !!isAct,
              className: 'dnp-gpu-chip' + (isAct ? ' is-active' : ''),
              'data-testid': 'dnp-gpu-chip-' + g.index,
              onClick: () => setSelectedGpuId(g.id),
            },
            h('span', { className: 'dnp-gpu-chip-id' }, 'GPU' + g.index),
            h('span', { className: 'dnp-gpu-chip-name' }, g.name),
            h('span', { className: 'dnp-gpu-chip-stat' },
              '利用率 ' + (u == null ? '—' : Math.round(u) + '%')),
            h('span', { className: 'dnp-gpu-chip-stat' },
              '显存 ' + (v == null ? '—' : Math.round(v) + '%')))
          }))
        : null

      const tilesBlock = h('div', { className: 'dnp-tele' },
        h(TeleTile, {
          testid: 'dnp-tile-util', label: '利用率', unit: '%',
          value: util == null ? null : String(Math.round(util)),
          note: util == null ? missingNote('util') : '',
          tone: util == null ? '' : (util > 90 ? 'fail' : util > 70 ? 'warn' : util > 35 ? 'ok' : 'info'),
          values: col('util'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-vram', label: '显存占用', unit: '%',
          value: vram == null ? null : String(Math.round(vram * 10) / 10),
          note: metric && metric.vramUsedMB != null && metric.vramTotalMB
            ? (Math.round(metric.vramUsedMB) + ' / ' + Math.round(metric.vramTotalMB) + ' MiB')
            : (vram == null ? missingNote('vram') : ''),
          tone: band(vram, 92, 80),
          values: col('vram'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-temp', label: '温度', unit: '°C',
          value: temp == null ? null : String(Math.round(temp)),
          note: temp == null ? missingNote('temp') : '',
          tone: band(temp, 85, 75),
          values: col('temp'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-power', label: '功耗', unit: 'W',
          value: power == null ? null : String(Math.round(power * 10) / 10),
          note: power == null ? missingNote('power') : '',
          tone: '',
          values: col('power'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-busy', label: '并发请求', unit: '',
          value: busyN == null ? null : String(busyN),
          note: busyN == null ? '暂无数据' : (busyN ? '正在处理' : '空闲'),
          tone: busyN ? 'info' : '',
          values: col('busy'),
        }),
        h(TeleTile, {
          testid: 'dnp-tile-ram', label: '内存池', unit: '%',
          value: ramPct == null ? null : String(Math.round(ramPct)),
          note: (warmUsedMB != null && warmBudgetMB > 0)
            ? (fmtRam(warmUsedMB) + ' / ' + fmtRam(warmBudgetMB))
            : '等待读取',
          tone: (ramPct == null || ramPct <= 0) ? '' : (ramPct > 90 ? 'fail' : ramPct > 75 ? 'warn' : 'info'),
          values: ramHistRef.current,
        }))

      const chartBlock = h('div', { className: 'hc-deck-chart' },
        h('div', { className: 'dnp-chart-head' },
          h('span', { className: 'dnp-chart-key is-util' }, h('i', null), '利用率 ',
            h('b', null, util == null ? '—' : Math.round(util) + '%')),
          h('span', { className: 'dnp-chart-key is-vram' }, h('i', null), '显存 ',
            h('b', null, vram == null ? '—' : Math.round(vram) + '%')),
          h('span', { className: 'hc-chart-samples' }, '最近 ' + series.length + ' 次采样')),
        series.length >= 2
          ? h(TeleChart, { series })
          : h('div', { className: 'dnp-chart-empty' }, '正在采集实时样本，首次读数到达后自动绘制双曲线。'))

      if (embedded) {
        return h('div', { className: 'hc-deck-console', 'data-testid': 'dnp-console-card', 'aria-label': '实时遥测控制台' },
          h('div', { className: 'hc-deck-flow-bar' },
            h(FlowRail, { nodes: flowNodes, live: running, summary: flowSummary })),
          h('div', { className: 'hc-deck-subhead' },
            h('div', { className: 'hc-deck-subhead-left' },
              h('span', { className: 'hc-deck-label' }, h(Icon, { name: 'pulse', size: 13 }), '实时遥测'),
              gpuStrip),
            h('div', { className: 'hc-card-side', 'data-testid': 'dnp-console-src' },
              '数据源：' + srcText + ' · 每 2 秒采样')),
          h('div', { className: 'hc-deck-bento' },
            tilesBlock,
            chartBlock))
      }

      return h('section', { className: 'hc-card', 'data-testid': 'dnp-console-card', 'aria-label': '实时遥测控制台' },
        h('div', { className: 'hc-card-head' },
          h('div', { className: 'hc-card-title' }, h(Icon, { name: 'pulse', size: 15 }), '实时遥测与管线'),
          h('div', { className: 'hc-card-side', 'data-testid': 'dnp-console-src' },
            '数据源：' + srcText + ' · 每 2 秒采样')),
        h('div', { className: 'hc-card-body' },
          gpuStrip,
          tilesBlock,
          h(FlowRail, { nodes: flowNodes, live: running }),
          chartBlock))
    }

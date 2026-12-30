    /* ------------------------------------------------------ pure utils --- */
    const modeOf = (id) => MODES.find((m) => m.id === id) || null
    /** 1.9.122：Strata 家族（三个变体 + 旧配置迁移别名） */
    const isStrataFramework = (id) => /^strata(?:-|$)/.test(String(id || ''))
    /** 1.9.123：框架 → 模型库分组（模型库随当前推理框架切换显示） */
    const frameworkFamilyOf = (id) => {
      const v = String(id || '').trim().toLowerCase()
      if (!v) return ''
      if (v === 'flm') return 'flm'
      if (v === 'amd-hybrid') return 'amd-hybrid'
      if (isStrataFramework(v)) return 'strata'
      if (v.startsWith('llamacpp')) return 'llamacpp'
      return ''
    }
    /**
     * 把任意形态的错误转成能读的一行文案。
     * 1.9.11：原来只认 `{message|reason}`，后端偶尔抛的是 `{code, detail}` 这类对象，
     * 或者 errors 数组里塞的是对象本身 → 界面出现「[object Object]」（用户截图）。
     * 现在多了两档兜底：常见字段名逐个试；再不行 JSON 化，绝不把对象原样拼进文案。
     */
    const errText = (e) => {
      if (e == null) return '请求失败'
      if (typeof e === 'string') return e || '请求失败'
      if (typeof e === 'number' || typeof e === 'boolean') return String(e)
      if (typeof e === 'object') {
        for (const k of ['message', 'reason', 'error', 'detail', 'msg', 'text']) {
          const v = e[k]
          if (typeof v === 'string' && v.trim()) return v.trim()
        }
        try {
          const s = JSON.stringify(e)
          // 空对象 / 只有内部字段时，宁可给通用文案，也别让用户看 "{}"
          return s && s !== '{}' && s !== '[]' ? s : '请求失败'
        } catch { return '请求失败' }
      }
      return String(e)
    }
    /** 框架 id → 面板上用的名字（错误提示里标明是哪个框架出错） */
    const updatesLabel = (id) => {
      const map = { flm: 'FastFlowLM', llamacpp: 'llama.cpp', all: '全部' }
      return map[String(id || '')] || String(id || '')
    }
    const pad2 = (n) => String(n).padStart(2, '0')
    const clockText = (ms) => {
      const d = new Date(Number(ms) || Date.now())
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
    }
    const sizeText = (n) => {
      const v = Number(n) || 0
      if (!v) return ''
      if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(1) + ' GB'
      return Math.round(v / 1024 / 1024) + ' MB'
    }
    const hubSizeText = (bytes) => {
      const v = Number(bytes) || 0
      if (!v) return '0 B'
      if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
      if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
      if (v >= 1024) return Math.round(v / 1024) + ' KB'
      return v + ' B'
    }
    /** OpenAI 兼容 Base URL：后端给什么用什么，只有缺 /v1 才补一次（1.3.2 去重语义） */
    function apiBaseOf(state) {
      const c = (state && state.config) || {}
      let base = String(c.apiUrl || '').replace(/\/+$/, '')
      if (!base) {
        const port = Number(c.runtimePort)
        const host = String(c.lanAddress || c.bindHost || '127.0.0.1')
        if (port) base = 'http://' + host + ':' + port
      }
      if (!base) return ''
      if (!/\/v1$/.test(base)) base += '/v1'
      return base
    }
    function modelsOf(state) {
      const raw = (state && state.models) || null
      /**
       * 1.9.18：**扁平数组也要补 backend**（这是「多模型加不进去 + 下拉框为空」的根因）。
       *
       * 用户实测：点「添加模型」报「未找到已安装的 GGUF 模型：
       * D:\LM_Studio_Models\mods\Hy-MT2-1.8B-Q8_0.gguf」，同时下拉框显示「请选择模型」。
       *
       * 后端 `svc.listModels()` 返回的 GGUF 项**没有 backend 字段**
       * （只有 file/path/name/sizeMB/quant/family/params）。旧实现在 `models` 是数组时
       * 直接 `return raw`，一个字段都不补 → 下游 `choicesFor` 的
       * `m.backend === 'llamacpp'` 全部落空 → 下拉框空 → 提交空 model → 报"未找到"。
       *
       * 现在两条数据路径（数组 / {flm,gguf}）产出的形状必须一致。
       */
      let list = []
      if (Array.isArray(raw)) {
        // 推断 backend 时要小心：扁平数组里**可能混着 FLM 项**。
        // GGUF 的特征是有 .gguf 文件名/路径，FLM 的特征是有 id 而没有 file。
        const infer = (m) => {
          if (!m || typeof m !== 'object') return { backend: 'llamacpp' }
          const fileish = String(m.file || m.path || '')
          if (/\.gguf$/i.test(fileish)) return { ...m, backend: 'llamacpp' }
          if (m.id && !fileish) return { ...m, backend: 'flm' }
          return { ...m, backend: 'llamacpp' }
        }
        list = raw.map((m) => (m && typeof m === 'object' && m.backend ? m : infer(m)))
      } else if (raw && typeof raw === 'object') {
        const flm = Array.isArray(raw.flm) ? raw.flm : []
        const gguf = Array.isArray(raw.gguf) ? raw.gguf : []
        const strata = Array.isArray(raw.strata) ? raw.strata : []
        const tts = Array.isArray(raw.tts) ? raw.tts : []
        list = [
          ...flm.map((m) => ({ ...m, backend: 'flm' })),
          ...gguf.map((m) => ({ ...m, backend: 'llamacpp' })),
          ...strata.map((m) => ({ ...m, backend: 'strata' })),
          ...tts.map((m) => ({ ...m, backend: 'onnx-tts', installed: true })),
        ]
      }
      // 兜底合并 state.tts.models，确保即便后端 models 是旧扁平数组也不会漏掉 TTS 模型
      const stateTts = (state && state.tts && Array.isArray(state.tts.models)) ? state.tts.models : []
      if (stateTts.length) {
        const seenTts = new Set(list.filter((m) => m && m.backend === 'onnx-tts').map((m) => String(m.id || m.path || m.name || '')))
        for (const tm of stateTts) {
          if (!tm) continue
          const tid = String(tm.id || tm.path || tm.name || '')
          if (tid && !seenTts.has(tid)) {
            seenTts.add(tid)
            list.push({ ...tm, backend: 'onnx-tts', installed: true })
          }
        }
      }
      const stateImgModels = (state && state.media && state.media.image && Array.isArray(state.media.image.models)) ? state.media.image.models : []
      if (stateImgModels.length) {
        const seenImg = new Set(list.filter((m) => m && m.backend === 'sd-image').map((m) => String(m.path || m.name || '')))
        for (const im of stateImgModels) {
          if (!im) continue
          const iid = String(im.path || im.name || '')
          if (iid && !seenImg.has(iid)) {
            seenImg.add(iid)
            list.push({ ...im, id: iid, backend: 'sd-image', installed: true })
          }
        }
      }
      const stateVidModels = (state && state.media && state.media.video && Array.isArray(state.media.video.models)) ? state.media.video.models : []
      if (stateVidModels.length) {
        const seenVid = new Set(list.filter((m) => m && m.backend === 'sd-video').map((m) => String(m.path || m.name || '')))
        for (const vm of stateVidModels) {
          if (!vm) continue
          const vid = String(vm.path || vm.name || '')
          if (vid && !seenVid.has(vid)) {
            seenVid.add(vid)
            list.push({ ...vm, id: vid, backend: 'sd-video', installed: true })
          }
        }
      }
      return list
    }
    function modelKey(m) {
      // 1.9.18：GGUF 的键优先用**文件名**，不要退到完整路径。
      // 用路径当 option.value 会同时造成两个问题：下拉框显示路径、
      // 以及后端按短名/路径匹配时对不上。
      if (m.backend === 'onnx-tts' || m.backend === 'sd-image' || m.backend === 'sd-video') return String(m.path || m.id || m.name || '')
      if (isStrataFramework(m.backend)) return String(m.path || m.file || m.id || m.name || '')
      if (m.backend === 'flm' || m.backend === 'amd-hybrid') return String(m.id || m.name || m.file || '')
      return String(m.file || m.name || m.path || '')
    }
    /**
     * 1.9.10：下拉框里**只显示模型名，不显示文件路径**。
     *
     * 用户反馈：GGUF 模型选择框里出现
     * `D:\LM_Studio_Models\mods\Hy-MT2-1.8B-Q8_0.gguf` 这样的完整路径，又长又没法看。
     * 原因是后端给的 gguf 项 `name` 字段本身就是路径（也有的是 `file` 字段带路径），
     * 直接拿来当 label 就会把整个绝对路径铺进选项。
     *
     * 展示层统一取「文件名主干」：去掉目录、去掉 `.gguf` 后缀。
     * 例：`D:\...\Hy-MT2-1.8B-Q8_0.gguf` → `Hy-MT2-1.8B-Q8_0`
     * 注意：只改**显示**，option.value 仍是 modelKey(m) 的完整路径（后端要靠它定位文件）。
     */
    const modelLeaf = (s) => {
      const raw = String(s == null ? '' : s).trim()
      if (!raw) return ''
      // 同时认 Windows 与 POSIX 分隔符
      const base = raw.split(/[\\/]/).pop() || raw
      return base.replace(/\.gguf$/i, '')
    }
    const modelName = (m) => {
      // 优先取明确的 name；但它常常就是路径，所以统一过一遍 modelLeaf
      const leaf = modelLeaf(m && (m.name || m.id))
      if (leaf) return leaf
      // 退回 file（GGUF 的真实文件名）
      const fromFile = modelLeaf(m && m.file)
      return fromFile || '模型'
    }
    function backendTitle(b) {
      const map = { flm: 'FLM · NPU', llamacpp: 'GGUF · llama.cpp', 'llamacpp-vulkan': 'GGUF · Vulkan', 'llamacpp-rocm': 'GGUF · ROCm', 'llamacpp-cuda': 'GGUF · CUDA', 'strata-cuda': 'GGUF · Strata CUDA', 'strata-hip': 'GGUF · Strata HIP', 'strata-sycl': 'GGUF · Strata SYCL', strata: 'GGUF · Strata', 'amd-hybrid': 'ONNX · AMD OGA', 'onnx-tts': 'ONNX · 语音克隆', 'sd-image': 'SD · 本地生图', 'sd-video': 'SD · 本地生视频' }
      return map[b] || String(b || '未知来源')
    }
    /* ---- 1.8.0 多显卡：设备号/厂商/显存 的展示小工具 ---- */
    function parseDeviceId(raw) {
      const text = String(raw == null ? '' : raw).trim()
      // HIP 是 ROCm 后端的实际前缀（--list-devices 报 `HIP0 ...`），必须一起认，
      // 否则 `HIP0 AMD ...` 会被当成纯名字，短名与设备号都取不到。
      const m = /^((?:Vulkan|CUDA|ROCm|HIP)\d+)\s*(.*)$/i.exec(text)
      if (!m) return { id: text, name: '' }
      return { id: m[1], name: m[2].trim() }
    }
    function vendorName(v) {
      const map = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel', qualcomm: 'Qualcomm' }
      return map[String(v || '').toLowerCase()] || (v ? String(v) : '未知厂商')
    }
    /**
     * GPU 显存的标准档位（MiB）。显卡容量只有这些规格，不会出现「15G」这种值。
     * 覆盖 NVIDIA/AMD/Intel 常见的消费级与数据中心配置。
     */
    const VRAM_STEPS_MB = Object.freeze([
      1024, 2048, 3072, 4096, 6144, 8192, 10240, 11264, 12288,
      16384, 20480, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072,
    ])

    /**
     * 把「观测到的显存」归一到标准容量档位（GB）。
     *
     * 为什么不能直接 `Math.round(mb / 1024)`（1.9.4 修的真实事故）：
     * 运行时读到的显存**不是标称容量**，会被三样东西吃掉一部分：
     *   1. ECC 校验区：Tesla 卡开 ECC 后固定占 1/16（16GB → 15360 MiB）；
     *   2. 驱动/固件保留区；
     *   3. 其它进程已占用。
     * 实测用户机器（Tesla T10，标称 16GB）：`--list-devices` 报 15359 MiB，
     * `Math.round(15359/1024)` = 15 → 界面写成「15G」，但**根本不存在 15G 的卡**。
     * 用户当场指出这个错误，要求不能再出现。
     *
     * 做法：取误差最小的标准档位，误差 ≤15% 才认同（ECC 6.25% + 保留区都在内）；
     * 误差过大说明是真的非标准容量，此时如实按观测值报，不硬套档位。
     */
    function vramCapacityGB(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return 0
      let best = 0
      let bestErr = Infinity
      for (const cap of VRAM_STEPS_MB) {
        const err = Math.abs(n - cap) / cap
        if (err < bestErr) { bestErr = err; best = cap }
      }
      if (bestErr <= 0.15) return Math.round(best / 1024)
      return Math.max(0, Math.round(n / 1024))
    }

    function vramText(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return '显存未知'
      if (n >= 8192) return '显存 ' + vramCapacityGB(n) + ' GB'
      return '显存约 ' + Math.round(n) + ' MB'
    }
    /**
     * 显卡厂商：先看名字 / 型号词，再看后端给的 vendor 字段。
     *
     * 1.9.80 起「凡是按卡列选项的地方」都走这一套，避免同一张卡在不同行出现
     * 带不带厂商前缀两种写法（用户截图：`Tesla T10 16G` vs `NVIDIA Tesla T10 16G`）。
     */
    const GPU_VENDOR_LABELS = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel', qualcomm: 'Qualcomm' }
    function gpuVendorTag(name, vendorHint) {
      const n = String(name || '')
      if (/^nvidia\b|tesla|quadro|geforce|\brtx\b|\bgtx\b/i.test(n)) return 'NVIDIA'
      if (/^amd\b|radeon|instinct|firepro/i.test(n)) return 'AMD'
      if (/^intel\b|^arc\b/i.test(n)) return 'Intel'
      return GPU_VENDOR_LABELS[String(vendorHint || '').trim().toLowerCase()] || ''
    }
    /** 去掉厂商前缀与商标符号；`Radeon` 是型号的一部分，保留（用户要求名字统一，不要求缩写）。 */
    function gpuModelText(name) {
      return String(name || '')
        .replace(/\(\s*(?:tm|r)\s*\)/gi, ' ')
        .replace(/[®™©]/g, ' ')
        .replace(/^(?:nvidia|amd|intel)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim()
    }
    /**
     * 面板里唯一的显卡文案：`AMD Radeon RX 9070 XT 16G` / `NVIDIA Tesla T10 16G`。
     *
     * 1.9.80 修「名称不统一」：绑定下拉有两条渲染路径各写各的名字——
     * 后端设备串那条会把 `Radeon` 去掉（`AMD RX 9070 XT 16G`），health 那条原样拼
     * （`0 AMD Radeon RX 9070 XT 16G`），而 `Tesla T10` 又不带厂商前缀。
     * 现在两条路径都调这里，只留一种写法：厂商前缀 + 官方型号 + 标称容量。
     *
     * 容量来自 `--list-devices` 的观测值（如 `(16304 MiB, 15419 MiB free)`），
     * **不是标称容量**：ECC 校验区、驱动保留区会吃掉一部分（实测 Tesla T10 标称
     * 16GB，ECC 开启时报 15359 MiB），所以必须经 `vramCapacityGB()` 归一，
     * 不能直接四舍五入成「15G」。没有显存信息就不带后缀，绝不猜。
     */
    function gpuDisplayLabel(g, opts) {
      const o = opts || {}
      if (!o.vramGB && !o.vramMB && g && g.canonicalName) return String(g.canonicalName)
      const name = String((g && (g.displayName || g.name)) || '')
      if (!name) return ''
      const vendor = gpuVendorTag(name, g && g.vendor)
      const model = gpuModelText(name)
      if (!model) return ''
      // 容量：显式给的优先，其次卡对象自带的（health 里是 vramGB，设备串是括号里的 MiB）
      const vramGBGiven = Number(o.vramGB) > 0 ? Number(o.vramGB) : (Number(g && g.vramGB) > 0 ? Number(g.vramGB) : 0)
      const vramMB = Number(o.vramMB) > 0 ? Number(o.vramMB) : (Number(g && g.vramMB) || 0)
      const vramGB = vramGBGiven > 0 ? Math.round(vramGBGiven) : vramCapacityGB(vramMB)
      // 型号里已经写了容量（如 `... 16GB`）就不再重复
      const cap = vramGB > 0 && !/\b\d+\s*G(?:B)?\b/i.test(model) ? ' ' + vramGB + 'G' : ''
      return ((vendor ? vendor + ' ' : '') + model + cap).trim()
    }
    /**
     * 按后端设备串（如 `CUDA0: Tesla T10`）定位对应的物理卡对象，
     * 供所有下拉框复用同一套 `GPU{n} · {规范名}（{设备id}）` 格式。
     */
    function findPhysGpuForDevice(bk, raw, physGpus) {
      const list = Array.isArray(physGpus) ? physGpus : []
      if (!list.length) return null
      const parsed = parseDeviceId(raw)
      const id = String(parsed.id || '')
      for (let i = 0; i < list.length; i++) {
        const g = list[i]
        if (!g || !Array.isArray(g.devices)) continue
        if (g.devices.some((d) => d && d.backend === bk && String(d.id || '') === id)) {
          return { gpu: g, index: g.index != null ? Number(g.index) : i }
        }
      }
      const rawVendor = gpuVendorTag(parsed.name || raw, '')
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
      const needle = norm(gpuModelText(parsed.name || raw))
      if (needle) {
        for (let i = 0; i < list.length; i++) {
          const g = list[i]
          if (!g) continue
          const gv = gpuVendorTag(g.canonicalName || g.displayName || g.name, g.vendor)
          if (rawVendor && gv && rawVendor !== gv) continue
          const gn = norm(gpuModelText(g.canonicalName || g.displayName || g.name))
          if (gn && (gn.includes(needle) || needle.includes(gn))) {
            return { gpu: g, index: g.index != null ? Number(g.index) : i }
          }
        }
      }
      if (rawVendor) {
        const sameVendor = []
        for (let i = 0; i < list.length; i++) {
          const g = list[i]
          if (!g) continue
          const gv = gpuVendorTag(g.canonicalName || g.displayName || g.name, g.vendor)
          if (gv === rawVendor) sameVendor.push({ gpu: g, index: g.index != null ? Number(g.index) : i })
        }
        if (sameVendor.length === 1) return sameVendor[0]
      }
      return null
    }
    /** 全 UI 统一的显卡下拉项格式：`GPU1 · NVIDIA Tesla T10 16G` 或 `GPU1 · NVIDIA Tesla T10 16G（CUDA0）` */
    function formatGpuOption(g, idx, backendDevId) {
      const gi = (g && g.index != null) ? Number(g.index) : idx
      const base = 'GPU' + gi + ' · ' + gpuDisplayLabel(g)
      return backendDevId ? (base + '（' + backendDevId + '）') : base
    }
    /**
     * ECC 标记：只有 NVIDIA 的数据中心卡才有 ECC。
     *
     * 1.9.80 修用户截图里的「9070 哪来的 ECC」：`eccSupported` 由后端按厂商写入，
     * AMD 卡恒为 null；但旧的界面回退逻辑（「本机只有一张支持 ECC 的卡就认它」）
     * 把 Tesla 的 ECC OFF 贴到了 AMD 的 Vulkan/ROCm 设备上。
     * 这里再加一道厂商闸门：推断不出 NVIDIA 就一律不显示。
     */
    function gpuEccTag(g) {
      if (!g) return ''
      const vendor = gpuVendorTag(g.displayName || g.name, g.vendor)
      if (vendor !== 'NVIDIA' || g.eccSupported !== true) return ''
      return g.eccEnabled ? 'ECC ON' : 'ECC OFF'
    }
    /**
     * 1.9.80：某个后端的设备串该显示什么 ECC 状态（'' = 不显示）。
     *
     * 旧实现对不上名字时的兜底是「本机只有一张支持 ECC 的卡就认它」，跨厂商也照贴，
     * 于是 AMD RX 9070 XT 的 Vulkan / ROCm 选项都多了 `· ECC OFF`。
     * 现在按三步取，每一步都先锁厂商：
     *   1. health 记的「设备号 → 物理卡」（`gpu.devices`）精确命中——面板后端
     *      在 mapInventory 里已经算好了，这是最可靠的一步；
     *   2. 同名厂商的卡名 / displayName 比对；
     *   3. 只剩一张 ECC 卡、且和设备推断出的厂商一致才认（兼容 WMI 报 Tesla T4、
     *      nvidia-smi 报 Tesla T10 这种同厂商改名）。
     */
    function eccTagOf(backend, raw, gpus) {
      const parsed = parseDeviceId(raw)
      const devName = String(parsed.name || '').replace(/\([^)]*\)/g, ' ')
      const devVendor = gpuVendorTag(devName)
      // 物理卡列表由调用方从 health 里取：这一层是模块作用域，拿不到组件里的 health。
      const cards = (Array.isArray(gpus) ? gpus : []).filter((g) => g && !g.virtual)
      // 1) 设备号精确对：这张设备挂在哪张物理卡上
      if (parsed.id) {
        for (const g of cards) {
          const list = Array.isArray(g.devices) ? g.devices : []
          if (list.some((d) => d && d.backend === backend && String(d.id) === String(parsed.id))) return gpuEccTag(g)
        }
      }
      // 2) 卡名比对：只和同厂商的卡比，AMD 的设备不会去对 Tesla 的名字
      const norm = (s) => String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()
      const dn = norm(devName)
      if (dn && devVendor) {
        for (const g of cards) {
          const gn = norm(g.displayName || g.name)
          if (!gn || gpuVendorTag(gn, g.vendor) !== devVendor) continue
          if (dn.includes(gn) || gn.includes(dn)) return gpuEccTag(g)
        }
      }
      // 3) 同厂商只剩一张 ECC 卡才兜底认
      const eccCards = cards.filter((g) => gpuEccTag(g) !== '')
      if (eccCards.length === 1 && devVendor === 'NVIDIA') return gpuEccTag(eccCards[0])
      return ''
    }
    function deviceShortName(raw) {
      const parsed = parseDeviceId(raw)
      let name = String(parsed.name || '')
      if (!name) return parsed.id || ''
      // 从名字尾部摘掉 `(16304 MiB, 15419 MiB free)` 这类括号，容量单独算
      const free = /\(\s*([\d.]+)\s*MiB\s*(?:,\s*([\d.]+)\s*MiB\s*free)?\s*\)/i.exec(name)
      if (free) name = name.slice(0, free.index).trim()
      const vramMB = free ? Number(free[1]) : 0
      // 归一到标准档位再显示：15359 MiB → 16G（不是 15G）
      return gpuDisplayLabel({ name }, { vramMB }) || parsed.id
    }
    function modelMeta(m) {
      const bits = []
      if (m.backend === 'flm') {
        if (m.size) bits.push(sizeText(m.size))
        if (m.ctx) bits.push('上下文 ' + m.ctx)
        const labels = Array.isArray(m.labels) ? m.labels.filter(Boolean) : []
        if (labels.length) bits.push(labels.join(' / '))
      } else if (isStrataFramework(m.backend)) {
        bits.push(m.format || 'Strata')
        if (m.sizeMB) bits.push(m.sizeMB + ' MB')
      } else if (m.backend === 'amd-hybrid') {
        bits.push(m.path || 'ONNX 模型包')
      } else {
        if (m.sizeMB) bits.push(m.sizeMB + ' MB')
        if (m.quant) bits.push(m.quant)
        if (m.params) bits.push('参数 ' + m.params)
        if (m.family) bits.push(m.family)
      }
      return bits.join(' · ')
    }
    function modelSource(m) {
      if (m.backend === 'flm') return 'FLM · Mods/FLM'
      if (m.backend === 'amd-hybrid') return 'OGA · 设置里的 ONNX 模型包'
      if (isStrataFramework(m.backend)) return '模型目录 · ' + (m.source || 'Mods/Strata')
      const p = String(m.path || '')
      const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
      return 'GGUF · ' + (i > 0 ? p.slice(0, i) : 'mods')
    }
    const optionOf = (inference, id) => (((inference || {}).options || []).find((o) => o.id === id)) || {}
    /** 1.9.0：结构化硬件清单（后端 detectHardware() 原样下发的 backends.hardware） */
    function hardwareOf(state) {
      const hw = (state && state.backends && state.backends.hardware) || null
      if (!hw || typeof hw !== 'object') return { available: false, npus: [], gpus: [], known: false }
      return {
        available: hw.available === true,
        npus: Array.isArray(hw.npus) ? hw.npus.filter((x) => x && typeof x === 'object') : [],
        gpus: Array.isArray(hw.gpus) ? hw.gpus.filter((x) => x && typeof x === 'object') : [],
        known: true,
      }
    }
    /** health 里那条 npu 自检项（老后端只有这条能用） */
    function npuHealthItem(state) {
      const items = ((state && state.health && state.health.items) || [])
      return items.find((x) => x && x.id === 'npu') || null
    }
    /**
     * 本机到底有没有 NPU —— 决定是否把 flm / amd-hybrid 两个框架藏掉。
     *
     * 降级顺序（从最可信到最不可信）：
     *   1. state.backends.hardware.npus —— 结构化清单，后端 detectHardware() 的结果。
     *      非空即「有」（顺带认 vendor 是 amd 的，用户问的就是 AMD NPU）；空数组即「无」。
     *      hardware 为 null/缺字段时**不能**直接判无，落到第 2 步。
     *   2. state.health.items 里 id === 'npu' 的自检项：
     *        - state === 'ok' 且有 detail  → 有；
     *        - state === 'warn' 且 detail 含「未探测到 NPU」→ 无；
     *        - 其它（探测失败、字段缺失）  → 不确定。
     *   3. 都不确定时返回 true（**不隐藏**）：宁可按老行为显示，也不能把一台真有 NPU 的机器
     *      的框架藏起来 —— 藏错了用户连入口都找不到，比多显示两个用不了的选项更糟。
     *
     * @param {object|null} state GET state 的响应
     * @returns {boolean} true = 有 NPU（或不确定，按有处理）
     */
    function hasNpu(state) {
      if (!state) return true
      const hw = hardwareOf(state)
      // 1) 结构化清单优先：npus 非空 → 有；明确给了空数组且探测本身没失败 → 无
      if (hw.known && hw.available) {
        if (hw.npus.length > 0) return true
        return false
      }
      // 2) 退回 health 的 npu 项（1.9.0 之前的老后端只有这条）
      const item = npuHealthItem(state)
      if (item) {
        const detail = String(item.detail || '')
        if (item.state === 'ok' && detail) return true
        if (item.state === 'warn' && /未探测到\s*NPU/i.test(detail)) return false
        if (item.state === 'fail') return true // 探测失败 ≠ 没有：按不确定处理，照常显示
      }
      // 3) 全都不确定：不隐藏
      return true
    }
    function backendsOf(state) {
      const b = (state && state.backends) || null
      if (!b) return { list: [], devices: [], skipped: [], chosen: null, download: null }
      const list = Array.isArray(b.list) ? b.list : Array.isArray(b.backends) ? b.backends : []
      return {
        list,
        devices: Array.isArray(b.devices) ? b.devices : [],
        skipped: Array.isArray(b.skipped) ? b.skipped : [],
        chosen: b.chosen || null,
        download: b.download || null,
        /**
         * 1.9.79：**Strata 的探测结果也要带出来**。
         * 它是外部托管框架，没有 `backends.list` 条目（那张表只登记插件能下载的运行时），
         * 状态/版本/路径全在 `backends.strata` 里。漏掉这一行，「推理运行时」就永远显示
         * 「未安装」——用户反馈的「推理运行时还是没有 strata 框架」有一半是这个原因。
         */
        strata: b.strata || null,
        hardware: b.hardware || null,
        deviceInventory: b.deviceInventory || null,
      }
    }
    /** 兼容真实后端 { inventory: [{backend, devices, error}] } 与扁平映射 { [bk]: {devices, error} } */
    function inventoryForBackend(backends, bk) {
      if (!backends || !bk) return null
      const di = backends.deviceInventory
      if (di && Array.isArray(di.inventory)) {
        const hit = di.inventory.find((x) => x && (x.backend === bk || x.id === bk))
        if (hit) return hit
      }
      if (di && typeof di === 'object' && di[bk] && typeof di[bk] === 'object') return di[bk]
      const list = Array.isArray(backends.list) ? backends.list : []
      return list.find((x) => x && x.id === bk) || null
    }
    function healthOf(state) {
      const raw = (state && state.health) || {}
      const items = Array.isArray(raw.items) ? raw.items : []
      // 1.9.12：`skipped` = 「本机没有这项能力」/「不适用」，不是问题，**不进「需注意」**。
      // 用户要求的「应该匹配设备实际情况，哪些显示哪些不显示」就落在这里：
      // 无 NPU 的机器上「未探测到 NPU」「FLM 可执行文件」不再占着黄框，
      // 但仍如实列在「展开全部」里（不隐藏事实，只是不报警）。
      const bad = items.filter((x) => x && typeof x === 'object' && x.state !== 'ok' && x.state !== 'skipped')
      const skipped = items.filter((x) => x && typeof x === 'object' && x.state === 'skipped')
      return { items, total: items.length, bad, skipped, ok: items.length - bad.length, at: raw.generatedAt || '' }
    }
    /** state 值域：ok / warn / fail；未知值不当 fail（当成"待确认"的 warn 展示，不算失败） */
    function healthTone(state) {
      if (state === 'fail') return 'err'
      if (state === 'warn') return 'warn'
      if (state === 'ok') return 'ok'
      return 'neutral'
    }
    function runtimeOf(state) {
      const rt = (state && (state.runtime || state.status)) || {}
      const slots = Array.isArray(rt.slots) ? rt.slots : []
      return {
        front: String(rt.front || ''),
        slots,
        switching: !!rt.switching,
        busyGlobal: Number(rt.busyGlobal) || 0,
        runtimeEnabled: rt.runtimeEnabled !== false,
        jobObject: !!rt.jobObject,
        /**
         * 1.9.104：router 概要。**引擎在跑但一个模型都没加载**是真实存在的状态
         * （懒加载 + llama.cpp 空闲清理），前端要能把它和「未运行」区分开。
         */
        routers: Array.isArray(rt.routers) ? rt.routers : [],
      }
    }
    /**
     * 1.9.104：槽位状态文案以**后端探测到的真实加载状态**为准。
     *
     * 用户原话：「别点击运行实际没运行，或者已经掉了但还显示运行中，
     * 实际没有模型加载但前端还显示模型加载绿灯」。
     *
     * loadState（后端每 2 秒问一次 router 的 /v1/models 得来）：
     *   loaded   → 真的能服务（绿）
     *   loading  → 模型正在加载（黄，转圈）
     *   unloaded → 引擎在、这个模型没加载（灰，下次请求会懒加载）
     *   unknown  → 刚启动还没探测过（退回 ready 缓存，避免闪一下灰）
     */
    const slotLoadState = (s) => String((s && s.loadState) || '')
    const slotStateText = (s) => !s ? '未知'
      : s.starting ? '正在加载'
        : slotLoadState(s) === 'loading' ? '模型加载中'
          : s.ready ? '已就绪'
            : slotLoadState(s) === 'unloaded' ? '未加载'
              : s.running ? '引擎运行中'
                : '待命中'
    const slotTone = (s) => !s ? 'idle'
      : s.starting ? 'warn'
        : slotLoadState(s) === 'loading' ? 'warn'
          : s.ready ? 'ok'
            : slotLoadState(s) === 'unloaded' ? 'idle'
              : s.running ? 'warn'
                : 'idle'
    function updatesOf(state) {
      const u = (state && state.updates) || {}
      // 运行时更新卡里的 Strata 可用性由后端检查最新 Release 后下发；未知/缺失一律视为无可用更新。
      const st = (u.strata && typeof u.strata === 'object') ? u.strata : null
      const strata = st ? {
        installed: st.installed === true,
        current: String(st.current || ''),
        latest: String(st.latest || ''),
        controlBuild: String(st.controlBuild || ''),
        engineVersion: String(st.engineVersion || ''),
        engineOutdated: st.engineOutdated === true,
        available: st.available === true,
        checked: st.checked === true,
        checkedAt: Number(st.checkedAt) || 0,
        error: String(st.error || ''),
      } : null
      const sdRaw = (u.sd && typeof u.sd === 'object') ? u.sd : null
      const sd = sdRaw ? {
        installed: sdRaw.installed === true,
        variant: String(sdRaw.variant || ''),
        current: String(sdRaw.current || ''),
        latest: String(sdRaw.latest || ''),
        available: sdRaw.available === true,
        checked: sdRaw.checked === true,
        checkedAt: Number(sdRaw.checkedAt) || 0,
        error: String(sdRaw.error || ''),
      } : null
      const ttsRaw = (u.tts && typeof u.tts === 'object') ? u.tts : null
      const tts = ttsRaw ? {
        installed: ttsRaw.installed === true,
        current: String(ttsRaw.current || ''),
        latest: String(ttsRaw.latest || ''),
        available: ttsRaw.available === true,
        checked: ttsRaw.checked === true,
        checkedAt: Number(ttsRaw.checkedAt) || 0,
        error: String(ttsRaw.error || ''),
      } : null
      return {
        items: Array.isArray(u.items) ? u.items : [],
        errors: Array.isArray(u.errors) ? u.errors.filter(Boolean) : [],
        checking: !!u.checking,
        checkedAt: Number(u.checkedAt) || 0,
        mirror: String(u.mirror || ''),
        progress: u.progress || null,
        strata,
        sd,
        tts,
      }
    }
    function startupArgsOf(state) {
      const a = (state && state.startupArgs) || {}
      return {
        file: String(a.file || ''),
        exists: !!a.exists,
        entries: Array.isArray(a.entries) ? a.entries : [],
        defaults: Array.isArray(a.defaults) ? a.defaults : [],
        errors: Array.isArray(a.errors) ? a.errors.filter(Boolean) : [],
        // Strata 的启动参数由模型调用表槽位 + 全局设置生成，不在 startup-args.json 模板里；
        // 后端随 startupArgs 下发只读摘要，这里不能丢掉否则诊断卡只剩 flm / llama.cpp。
        strata: Array.isArray(a.strata) ? a.strata.filter((x) => x && typeof x === 'object') : [],
      }
    }
    function securityOf(state) {
      const c = (state && state.config) || {}
      const exposure = c.exposure || (state && state.security && state.security.exposure) || {}
      return {
        exposure,
        lanOpen: exposure.lanOpen === true,
        lanNoAuth: exposure.lanNoAuth === true,
        hasToken: c.hasApiToken === true || exposure.hasToken === true,
        tokenWeak: exposure.tokenWeak === true,
        tokenHint: String(c.tokenHint || (state && state.security && state.security.tokenHint) || ''),
        configFile: String(c.configFile || ''),
        configDrift: Array.isArray((state || {}).configDrift) ? (state || {}).configDrift.filter(Boolean) : [],
      }
    }
    /** 运行态（含 20s 覆盖层）：把"刚点亮"的槽位当成 ready，直到覆盖层过期或被停止清空 */
    /**
     * 1.9.17：给运行视图加 `stage` —— 状态灯的**唯一数据源**。
     *
     * 用户要的是「启动推理后状态灯显示当前进度：加载框架什么颜色，加载模型什么颜色，
     * 直到开始运行什么颜色，停止推理后熄灭；异常状态是什么颜色」。
     * 原来只有 key/tone/text，界面只能笼统显示"模型加载中"，分不清是在拉框架
     * 还是在加载模型——而这两个阶段耗时差别很大，用户需要知道卡在哪一步。
     *
     * stage 取值：loading(读状态) / pulling(拉框架) / loading-model(加载模型) /
     *             ready(就绪) / stopping(停止中) / error(异常) / idle(熄灭)
     */
    /**
     * 2.0.1 修复：Strata 新版下载行是 "downloading the engine for inkling2 0.1.83: 60%"，
     * 而后端 strataUpdateProgress 旧正则只认 "downloading engine ..."，于是 phaseLabel/percent
     * 永远停在「读取签名更新源」、界面看起来像 50% 卡死。最新 line 仍是真实的，
     * 这里从 line 兜底解析出阶段和百分比（后端解析器同步修复，双保险）。
     */
    function strataUpdateDisplay(st) {
      if (!st || typeof st !== 'object') return { running: false, label: '', percent: null, stage: '', error: '' }
      const valid = (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null
      let percent = valid(st.percent)
      let stage = String(st.phaseLabel || '')
      const m = String(st.line || '').match(/^downloading\s+(?:the\s+)?(engine|Control)\s+(.+?)\s*:\s*(\d+)%\s*$/i)
      if (m) {
        percent = valid(Number(m[3]))
        const target = String(m[2]).replace(/^for\s+/i, '')
        stage = '下载 ' + (/^engine$/i.test(m[1]) ? '引擎' : 'Control') + ' ' + target + '：' + percent + '%'
      }
      const error = st.state === 'error' ? String(st.error || st.reason || '') : ''
      return { running: st.state === 'running', label: stage, percent, stage, error }
    }
    function runtimeView(state, overlay) {
      if (!state) return { key: 'loading', stage: 'loading', text: '正在读取状态', tone: '', live: false }
      const rt = runtimeOf(state)
      const inf = state.inference || {}
      // 异常优先：引擎报错时不能显示"未运行"，否则用户以为一切正常
      /**
       * 1.9.79 修：这里原来判 `s.error || s.failed === true`，但 `status()` 从来
       * 不产出这两个字段（它给的是 `lastError`）—— 所以这个分支是**死代码**，
       * 异常态灯从来没亮过：模型 500、连不上上游，界面照样一片绿。
       * 现在按 `lastError` 判，且只认 5xx / 连接失败（4xx 是请求本身的问题，
       * 不该把整个运行视图打成异常）。
       */
      const errSlot = rt.slots.find((s) => s && (s.error || s.failed === true
        || (s.lastError && Number(s.lastError.status) >= 500)))
      if (errSlot) {
        const le = errSlot.lastError
        const why = errSlot.error
          ? String(errSlot.error)
          : (le ? ((le.status || '') + ' ' + (le.message || '')).trim() : '')
        return {
          key: 'error', stage: 'error', tone: 'fail', live: false,
          text: '上游请求失败' + (why ? '：' + why.slice(0, 60) : ''),
        }
      }
      if (inf.stopping || rt.stopping) return { key: 'stopping', stage: 'stopping', text: '正在停止', tone: 'warn', live: false }
      if (rt.switching || inf.switching) return { key: 'switching', stage: 'pulling', text: '正在切换框架', tone: 'warn', live: false }
      if (rt.slots.some((s) => s && s.starting)) {
        // 框架已出包但模型权重还没加载完 → 阶段要分开，用户才知道卡在哪
        const pulling = rt.slots.some((s) => s && s.starting && (s.phase === 'runtime' || s.downloading))
        return {
          key: 'starting', stage: pulling ? 'pulling' : 'loading-model',
          text: pulling ? '正在准备运行时' : '正在加载模型', tone: 'warn', live: false,
        }
      }
      /**
       * 1.9.104：模型级加载中（router 懒加载时从这里开始）。
       * 比原来的「starting」更细：starting 是插件在 ensure，loadState=loading 是
       * llama.cpp 真在往显存里灌权重 —— 后者才是用户要等的那几十秒。
       */
      if (rt.slots.some((s) => s && !s.starting && slotLoadState(s) === 'loading')) {
        return { key: 'starting', stage: 'loading-model', text: '模型加载中', tone: 'warn', live: false }
      }
      const liveIds = overlay && overlay.until > Date.now() && Array.isArray(overlay.ids) ? overlay.ids : []
      const live = rt.slots.filter((s) => s && (s.ready === true || liveIds.indexOf(s.id) >= 0))
      if (live.length) return { key: 'running', stage: 'ready', text: '推理已就绪', tone: 'ok', live: true }
      /**
       * 引擎在跑、但一个模型都没加载（懒加载的正常状态，或者刚被 llama.cpp 清理）。
       * 这一格以前会写成「推理已就绪」（s.ready 缓存骗人），用户点开划线却要等几十秒。
       */
      const engineUp = rt.slots.some((s) => s && s.running)
        || rt.routers.some((r) => r && r.ready)
      if (engineUp) return { key: 'warm', stage: 'loading-model', text: '引擎已启动 · 模型未加载', tone: 'warn', live: false }
      return { key: 'idle', stage: 'idle', text: '待命中', tone: 'idle', live: false }
    }
    function selectionFrom(state) {
      const c = (state && state.config) || {}
      const inf = (state && state.inference) || {}
      const selected = modeOf(c.backendPref) ? c.backendPref : modeOf(inf.selected) ? inf.selected : ''
      const picks = { ...(c.pinned || {}) }
      // 1.9.15：把**配置里的所有槽位**也作为 picks 的兜底来源（原来只读运行中的 slots）。
      // 「保存并切换」只写配置、不加载模型，`runtime.slots` 那时是空的，
      // 一旦 `config.pinned` 因任何原因没带上这个后端，`picks[selected]` 就是空 →
      // 下拉框匹配不到 option，浏览器显示第一个「请选择模型」。
      // 配置槽位是权威的（后端就是这么存的），用它兜底比依赖运行态稳。
      for (const s of (c.slots || [])) {
        if (s && s.backend && s.model && !picks[s.backend]) picks[s.backend] = s.model
      }
      // 已启用槽位里的模型是"真实在跑的"，pinned 缺省时用它兜底
      const rt = runtimeOf(state)
      for (const s of rt.slots) if (s && s.backend && s.model && !picks[s.backend]) picks[s.backend] = s.model
      return { selected, picks }
    }
    function settingsFrom(config) {
      const c = config || {}
      return {
        displayName: c.displayName || '',
        dataRoot: c.dataRoot || '',
        runtimePaths: Object.fromEntries(RUNTIME_PATH_IDS.map((id) => [id, ((c.runtimePaths || {})[id]) || ''])),
        // 1.9.78：Strata 的路径与启动参数（它不归插件下载，所以不在 RUNTIME_IDS 里）
        strataExe: c.strataExe || '',
        strataStartTimeoutSec: String(c.strataStartTimeoutSec == null ? 14400 : c.strataStartTimeoutSec),
        strataDataDir: c.strataDataDir || '',
        // 1.9.79：框架更新下载镜像（后端一直支持 updateMirror，前端此前没有入口）
        updateMirror: c.updateMirror || '',
        oga: {
          pythonExe: (c.oga || {}).pythonExe || '',
          sdkRoot: (c.oga || {}).sdkRoot || '',
          modelDir: (c.oga || {}).modelDir || '',
        },
        deviceBinding: Object.fromEntries(DEVICE_BINDING_BACKENDS.map((id) => [id, ((c.deviceBinding || {})[id]) || ''])),
        /**
         * 1.9.82：懒加载 / 显存策略。
         * 数字用字符串存（与其它 Field 一致），保存时再转回数字。
         */
        lazyLoad: {
          enabled: c.lazyLoad ? c.lazyLoad.enabled !== false : true,
          minFreeVramMB: String(c.lazyLoad && c.lazyLoad.minFreeVramMB != null ? c.lazyLoad.minFreeVramMB : 1024),
          adaptiveIdle: c.lazyLoad ? c.lazyLoad.adaptiveIdle !== false : true,
          preemptKeepLoaded: !!(c.lazyLoad && c.lazyLoad.preemptKeepLoaded),
          moeAuto: c.lazyLoad ? c.lazyLoad.moeAuto !== false : true,
          strataIdleUnloadSec: String(c.lazyLoad && c.lazyLoad.strataIdleUnloadSec != null ? c.lazyLoad.strataIdleUnloadSec : 300),
          strataMinFreeVramMB: String(c.lazyLoad && c.lazyLoad.strataMinFreeVramMB != null ? c.lazyLoad.strataMinFreeVramMB : 1024),
        },
        computeBase: /^(vulkan|cuda|rocm)$/.test(String(c.computeBase || '').toLowerCase()) ? String(c.computeBase).toLowerCase() : '',
        preferredGpu: c.preferredGpu != null && /^(?:\d+(?:,\d+)*|cpu)$/i.test(String(c.preferredGpu).trim()) ? String(c.preferredGpu).trim().toLowerCase() : '',
        advancedHardwareMode: c.advancedHardwareMode === true,
        tts: {
          enabled: !!(c.tts && c.tts.enabled),
          provider: String((c.tts && c.tts.provider) || 'auto'),
          deviceId: String((c.tts && c.tts.deviceId) || ''),
          model: String((c.tts && c.tts.model) || ''),
          runtimeExe: String((c.tts && c.tts.runtimeExe) || ''),
          alias: String((c.tts && c.tts.alias) || 'tts'),
          keepLoaded: !!(c.tts && c.tts.keepLoaded),
          tasks: Array.isArray(c.tts && c.tts.tasks) ? c.tts.tasks.slice() : ['tts', 'voice-clone'],
          idleSec: String(c.tts && c.tts.idleSec != null ? c.tts.idleSec : 300),
          sampleRate: String(c.tts && c.tts.sampleRate != null ? c.tts.sampleRate : 24000),
          speed: String(c.tts && c.tts.speed != null ? c.tts.speed : 1),
        },
        scheduler: {
          targetGpu: String((c.scheduler && c.scheduler.targetGpu) || ''),
          vramBudgetMB: String(c.scheduler && c.scheduler.vramBudgetMB != null ? c.scheduler.vramBudgetMB : 0),
          ramBudgetMB: String(c.scheduler && c.scheduler.ramBudgetMB != null ? c.scheduler.ramBudgetMB : 0),
          preemptPolicy: String((c.scheduler && c.scheduler.preemptPolicy) || 'yield'),
          evictSettleMs: String(c.scheduler && c.scheduler.evictSettleMs != null ? c.scheduler.evictSettleMs : 400),
          keepCpuServices: c.scheduler ? c.scheduler.keepCpuServices !== false : true,
        },
        media: {
          ffmpegExe: String((c.media && c.media.ffmpegExe) || ''),
          projectsDir: String((c.media && c.media.projectsDir) || ''),
          image: {
            backend: String((c.media && c.media.image && c.media.image.backend) || 'auto'),
            deviceId: String((c.media && c.media.image && c.media.image.deviceId) || ''),
            exePath: String((c.media && c.media.image && c.media.image.exePath) || ''),
            model: String((c.media && c.media.image && c.media.image.model) || ''),
            endpoint: String((c.media && c.media.image && c.media.image.endpoint) || ''),
            apiKey: '',
            hasApiKey: !!(c.media && c.media.image && c.media.image.hasApiKey),
          },
          video: {
            backend: String((c.media && c.media.video && c.media.video.backend) || 'auto'),
            deviceId: String((c.media && c.media.video && c.media.video.deviceId) || ''),
            endpoint: String((c.media && c.media.video && c.media.video.endpoint) || ''),
            model: String((c.media && c.media.video && c.media.video.model) || ''),
            apiKey: '',
            hasApiKey: !!(c.media && c.media.video && c.media.video.hasApiKey),
          },
        },
        workflow: {
          scriptSlot: String((c.workflow && c.workflow.scriptSlot) || ''),
          qaSlot: String((c.workflow && c.workflow.qaSlot) || ''),
          burnSubtitles: !!(c.workflow && c.workflow.burnSubtitles),
          bgmPath: String((c.workflow && c.workflow.bgmPath) || ''),
        },
        download: {
          threads: String(c.download && c.download.threads != null ? c.download.threads : 0),
          maxSpeedMBps: String(c.download && c.download.maxSpeedMBps != null ? c.download.maxSpeedMBps : 0),
          retries: String(c.download && c.download.retries != null ? c.download.retries : 3),
          mirror: String((c.download && c.download.mirror) || 'hf-mirror'),
          keepPartialOnError: c.download ? c.download.keepPartialOnError !== false : true,
        },
        frontPort: String(c.frontPort == null ? 47300 : c.frontPort),
        lanAccess: c.lanAccess === true,
        lanNoAuth: c.lanNoAuth === true,
        apiToken: '',
        clearToken: false,
      }
    }
    function settingsPatch(draft) {
      const port = Number(draft.frontPort)
      if (!/^\d+$/.test(String(draft.frontPort)) || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('端口必须是 0–65535 的整数；0 表示自动分配。')
      }
      const t = (v) => String(v == null ? '' : v).trim()
      const patch = {
        displayName: t(draft.displayName),
        dataRoot: t(draft.dataRoot),
        runtimePaths: Object.fromEntries(RUNTIME_PATH_IDS.map((id) => [id, t(draft.runtimePaths[id])])),
        // 1.9.78：Strata 路径 / 启动超时 / 数据目录
        strataExe: t(draft.strataExe),
        strataStartTimeoutSec: (() => {
          const n = Number(t(draft.strataStartTimeoutSec) || 14400)
          if (!Number.isInteger(n) || n < 60 || n > 86400) throw new Error('Strata 启动超时必须是 60–86400 的整数秒。')
          return n
        })(),
        strataDataDir: t(draft.strataDataDir),
        /**
         * 更新镜像：后端 withMirror 只认 `^https://`，其余（含空）一律用默认
         * gh-proxy；`off`/`direct` 表示直连 GitHub。镜像同时用于更新检查、安装与下载。前端先校验一遍，免得用户填了
         * 一个 `gh-proxy.com`（没有协议头）却以为生效了。
         */
        updateMirror: (() => {
          const v = t(draft.updateMirror)
          if (!v || /^(off|direct|none)$/i.test(v) || /^https:\/\//i.test(v)) return v
          throw new Error('更新镜像要么留空（用默认国内镜像），要么填 https:// 开头的镜像前缀，或填 off 表示直连 GitHub。')
        })(),
        oga: { pythonExe: t(draft.oga.pythonExe), sdkRoot: t(draft.oga.sdkRoot), modelDir: t(draft.oga.modelDir) },
        // 1.8.0：多显卡绑定（空 = 自动）；后端会再按设备号形态校验一次
        deviceBinding: Object.fromEntries(DEVICE_BINDING_BACKENDS.map((id) => [id, t(draft.deviceBinding[id])])),
        /** 1.9.82：懒加载 / 显存策略（后端逐字段 clamp，空值回退默认） */
        lazyLoad: {
          enabled: !!draft.lazyLoad.enabled,
          minFreeVramMB: Number(draft.lazyLoad.minFreeVramMB) || 0,
          adaptiveIdle: !!draft.lazyLoad.adaptiveIdle,
          preemptKeepLoaded: !!draft.lazyLoad.preemptKeepLoaded,
          moeAuto: !!draft.lazyLoad.moeAuto,
          strataIdleUnloadSec: Number(draft.lazyLoad.strataIdleUnloadSec) || 0,
          strataMinFreeVramMB: Number(draft.lazyLoad.strataMinFreeVramMB) || 0,
        },
        computeBase: /^(vulkan|cuda|rocm)$/.test(t(draft.computeBase).toLowerCase()) ? t(draft.computeBase).toLowerCase() : '',
        preferredGpu: /^(?:\d+(?:,\d+)*|cpu)$/i.test(t(draft.preferredGpu)) ? t(draft.preferredGpu).toLowerCase() : '',
        advancedHardwareMode: draft.advancedHardwareMode === true,
        tts: {
          enabled: !!(draft.tts && draft.tts.enabled),
          provider: t(draft.tts && draft.tts.provider) || 'auto',
          deviceId: t(draft.tts && draft.tts.deviceId),
          model: t(draft.tts && draft.tts.model),
          runtimeExe: t(draft.tts && draft.tts.runtimeExe),
          alias: t(draft.tts && draft.tts.alias) || 'tts',
          keepLoaded: !!(draft.tts && draft.tts.keepLoaded),
          tasks: Array.isArray(draft.tts && draft.tts.tasks) ? draft.tts.tasks.slice() : ['tts', 'voice-clone'],
          idleSec: Number(t(draft.tts && draft.tts.idleSec) || 300) || 0,
          sampleRate: Number(t(draft.tts && draft.tts.sampleRate) || 24000) || 24000,
          speed: Number(t(draft.tts && draft.tts.speed) || 1) || 1,
        },
        ...(draft.scheduler ? {
          scheduler: {
            targetGpu: t(draft.scheduler.targetGpu),
            vramBudgetMB: Number(t(draft.scheduler.vramBudgetMB) || 0) || 0,
            ramBudgetMB: Number(t(draft.scheduler.ramBudgetMB) || 0) || 0,
            preemptPolicy: t(draft.scheduler.preemptPolicy) || 'yield',
            evictSettleMs: Number(t(draft.scheduler.evictSettleMs) || 400) || 0,
            keepCpuServices: draft.scheduler.keepCpuServices !== false,
          },
        } : {}),
        ...(draft.media ? {
          media: {
            ffmpegExe: t(draft.media.ffmpegExe),
            projectsDir: t(draft.media.projectsDir),
            image: draft.media.image ? {
              backend: t(draft.media.image.backend) || 'auto',
              deviceId: t(draft.media.image.deviceId),
              exePath: t(draft.media.image.exePath),
              model: t(draft.media.image.model),
              endpoint: t(draft.media.image.endpoint),
              ...(t(draft.media.image.apiKey) ? { apiKey: t(draft.media.image.apiKey) } : {}),
            } : undefined,
            video: draft.media.video ? {
              backend: t(draft.media.video.backend) || 'auto',
              deviceId: t(draft.media.video.deviceId),
              endpoint: t(draft.media.video.endpoint),
              model: t(draft.media.video.model),
              ...(t(draft.media.video.apiKey) ? { apiKey: t(draft.media.video.apiKey) } : {}),
            } : undefined,
          },
        } : {}),
        ...(draft.workflow ? {
          workflow: {
            scriptSlot: t(draft.workflow.scriptSlot),
            qaSlot: t(draft.workflow.qaSlot),
            burnSubtitles: !!draft.workflow.burnSubtitles,
            bgmPath: t(draft.workflow.bgmPath),
          },
        } : {}),
        ...(draft.download ? {
          download: {
            threads: (() => {
              const n = Number(t(draft.download.threads) || 0)
              if (!Number.isInteger(n) || n < 0 || n > 16) throw new Error('并发下载线程数必须是 0–16 的整数（0 表示自动）。')
              return n
            })(),
            maxSpeedMBps: (() => {
              const raw = t(draft.download.maxSpeedMBps)
              if (!raw || raw === '0') return 0
              const n = Number(raw)
              if (!Number.isFinite(n) || n < 0 || n > 10000) throw new Error('下载限速必须是 0–10000 的数字（单位 MB/s，0 表示不限速）。')
              return Math.round(n * 100) / 100
            })(),
            retries: (() => {
              const n = Number(t(draft.download.retries) || 0)
              if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error('失败自动重试次数必须是 0–10 的整数。')
              return n
            })(),
            mirror: /^(hf-mirror|modelscope)$/i.test(t(draft.download.mirror)) ? t(draft.download.mirror).toLowerCase() : 'hf-mirror',
            keepPartialOnError: draft.download.keepPartialOnError !== false,
          },
        } : {}),
        frontPort: port,
        lanAccess: !!draft.lanAccess,
        lanNoAuth: !!draft.lanNoAuth,
      }
      const token = t(draft.apiToken)
      if (draft.clearToken) patch.apiToken = ''
      else if (token) {
        if (TOKEN_PLACEHOLDER.test(token)) throw new Error('Token 不能填占位值（••••）；留空表示保留现有 Token。')
        if (token.length < 16) throw new Error('Token 至少 16 个字符（建议 32 字节以上随机串）。')
        patch.apiToken = token
      }
      return patch
    }
    function choicesFor(state, id) {
      const models = modelsOf(state)
      if (id === 'onnx-tts') return models.filter((m) => m.backend === 'onnx-tts' && m.installed !== false)
      if (id === 'sd-cpp') return models.filter((m) => (m.backend === 'sd-image' || m.backend === 'sd-video') && m.installed !== false)
      if (id === 'flm' || id === 'amd-hybrid') return models.filter((m) => m.backend === id && m.installed !== false)
      if (isStrataFramework(id)) {
        const seen = new Set()
        const out = []
        for (const m of models) {
          if (!isStrataFramework(m.backend)) continue
          if (m.installed === false) continue
          const key = modelKey(m)
          if (!key || seen.has(key)) continue
          seen.add(key)
          out.push(m)
        }
        return out
      }
      /**
       * 1.9.16：按 modelKey 去重。
       *
       * 用户截图：GGUF 下拉框里出现两个一模一样的 `Hy-MT2-1.8B-Q8_0`。
       * 后端的 `listModels()` 按 realpath 去过重，但同一次扫描里
       * `mods/llamacpp/` 与 `mods/` 两个根都可能命中同一文件（一个走 m.file、一个走 m.path），
       * 于是前端拿到两条 modelKey 相同的记录，下拉框就渲染出两个同名选项。
       * 这里以 modelKey 为准收敛一次（保留先出现的，它的字段最全）。
       */
      const seen = new Set()
      const out = []
      for (const m of models) {
        if (!(m.backend === 'llamacpp' || String(m.backend || '').startsWith('llamacpp-'))) continue
        if (m.installed === false) continue
        const key = modelKey(m)
        if (!key || seen.has(key)) continue
        seen.add(key)
        out.push(m)
      }
      return out
    }
    function groupModels(models) {
      const groups = { flm: [], llamacpp: [], strata: [], 'amd-hybrid': [] }
      for (const m of models) {
        const key = m.backend === 'flm' ? 'flm'
          : m.backend === 'amd-hybrid' ? 'amd-hybrid'
            : isStrataFramework(m.backend) ? 'strata' : 'llamacpp'
        groups[key].push(m)
      }
      return groups
    }
    async function copyToClipboard(text) {
      const value = String(text || '')
      if (!value) return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* 落到 execCommand 降级 */ }
      let area = null
      try {
        area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', 'true')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        return !!ok
      } catch {
        return false
      } finally {
        if (area && area.parentNode) {
          try { area.parentNode.removeChild(area) } catch {}
        }
      }
    }

    /* ----------------------------------------- shared GPU & slot helpers --- */
    function extractPhysGpus(health, backends) {
      const gpuItem = ((health && health.items) || []).find((x) => x && x.id === 'gpu') || {}
      const rawPhys = Array.isArray(gpuItem.gpus) && gpuItem.gpus.length
        ? gpuItem.gpus
        : (backends && backends.hardware && Array.isArray(backends.hardware.gpus) ? backends.hardware.gpus : [])
      return rawPhys.filter((g) => g && !g.virtual)
    }
    function mergeSlots(runtimeSlots, configSlots) {
      const cfgList = Array.isArray(configSlots) ? configSlots : []
      const rtList = Array.isArray(runtimeSlots) ? runtimeSlots : []
      const byId = new Map()
      for (const cs of cfgList) {
        if (cs && cs.id) byId.set(cs.id, { ...cs })
      }
      for (const rs of rtList) {
        if (!rs || !rs.id) continue
        const cfgSl = byId.get(rs.id)
        byId.set(rs.id, cfgSl
          ? { ...cfgSl, ...rs, embed: cfgSl.embed === true || rs.embed === true, mmproj: rs.mmproj || cfgSl.mmproj || '', alias: rs.alias || cfgSl.alias || '' }
          : { ...rs })
      }
      return Array.from(byId.values())
    }

    /* ----------------------------------------- compute base & GPU compat --- */
    function isGpuNvidia(g) {
      return String(gpuVendorTag(g && (g.canonicalName || g.displayName || g.name), g && g.vendor) || '').toLowerCase() === 'nvidia'
    }
    function isGpuAmd(g) {
      return String(gpuVendorTag(g && (g.canonicalName || g.displayName || g.name), g && g.vendor) || '').toLowerCase() === 'amd'
    }
    function availableComputeBases(physGpus) {
      const list = Array.isArray(physGpus) ? physGpus.filter((g) => g && !g.virtual) : []
      const hasNv = list.some(isGpuNvidia)
      const hasAmd = list.some(isGpuAmd)
      if (hasNv && hasAmd) return ['vulkan', 'cuda', 'rocm']
      if (hasNv) return ['cuda', 'vulkan']
      if (hasAmd) return ['vulkan', 'rocm']
      return ['vulkan']
    }
    function computeBaseLabel(base) {
      return ({ vulkan: 'Vulkan（跨厂通用）', cuda: 'CUDA（NVIDIA 专用）', rocm: 'ROCm（AMD 专用）' })[String(base || '').toLowerCase()] || '未锁定 / 自动'
    }
    function gpuDriverModelOf(gpu, backends, physGpus) {
      if (gpu && gpu.driverModel) return String(gpu.driverModel).toUpperCase()
      const smi = backends && backends.hardware && Array.isArray(backends.hardware.nvidiaDriverModels)
        ? backends.hardware.nvidiaDriverModels
        : []
      if (!smi.length || !isGpuNvidia(gpu)) return ''
      if (gpu && gpu.busId) {
        const byBus = smi.find((m) => m && m.busId && String(m.busId).toLowerCase() === String(gpu.busId).toLowerCase())
        if (byBus && byBus.driverModel) return String(byBus.driverModel).toUpperCase()
      }
      const nvList = (Array.isArray(physGpus) ? physGpus : [gpu]).filter(isGpuNvidia)
      if (nvList.length === 1 && smi.length === 1 && smi[0] && smi[0].driverModel) {
        return String(smi[0].driverModel).toUpperCase()
      }
      const gn = String((gpu && (gpu.displayName || gpu.name)) || '').toLowerCase()
      const byName = smi.find((m) => m && m.name && gn && (gn.includes(String(m.name).toLowerCase()) || String(m.name).toLowerCase().includes(gn)))
      return (byName && byName.driverModel) ? String(byName.driverModel).toUpperCase() : ''
    }
    function evaluateGpuCompatibility(gpu, computeBase, backends, physGpus) {
      const base = String(computeBase || '').trim().toLowerCase()
      if (!/^(vulkan|cuda|rocm)$/.test(base)) return { compatible: true, tone: 'ok', badge: '', reason: '' }
      const inv = inventoryForBackend(backends, 'llamacpp-' + base)
      const invDevs = (inv && Array.isArray(inv.devices) && inv.devices.length) ? inv.devices : null
      const sysVkDevs = (base === 'vulkan' && backends && backends.hardware && Array.isArray(backends.hardware.vulkanDevices) && backends.hardware.vulkanDevices.length)
        ? backends.hardware.vulkanDevices
        : null
      const devs = invDevs || sysVkDevs
      const matchesInv = () => {
        if (!devs) return true
        return devs.some((raw) => {
          const hit = findPhysGpuForDevice('llamacpp-' + base, raw, physGpus || [gpu])
          if (hit && hit.gpu) {
            if (gpu.index != null && hit.gpu.index != null && Number(gpu.index) === Number(hit.gpu.index)) return true
            if (String(hit.gpu.name || '') === String(gpu.name || '')) return true
          }
          const gn = String((gpu && (gpu.displayName || gpu.name)) || '').toLowerCase()
          const rt = String(raw || '').toLowerCase()
          return (gn && rt.includes(gn)) || (rt && gn.includes(rt))
        })
      }
      if (base === 'cuda') {
        if (!isGpuNvidia(gpu)) return { compatible: false, tone: 'warn', badge: '无法调用 CUDA', reason: '非 NVIDIA 显卡不支持 CUDA' }
        if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 CUDA 枚举', reason: 'CUDA 运行时未枚举到该显卡' }
        return { compatible: true, tone: 'ok', badge: 'CUDA 可用', reason: '' }
      }
      if (base === 'rocm') {
        if (!isGpuAmd(gpu)) return { compatible: false, tone: 'warn', badge: '无法调用 ROCm', reason: '非 AMD 显卡不支持 ROCm' }
        if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 ROCm 枚举', reason: 'ROCm 运行时未枚举到该显卡' }
        return { compatible: true, tone: 'ok', badge: 'ROCm 可用', reason: '' }
      }
      // vulkan：TCC 模式必然无 Vulkan；其次按 llama-server / 系统 vulkaninfo 枚举校验
      if (gpuDriverModelOf(gpu, backends, physGpus) === 'TCC') {
        return { compatible: false, tone: 'warn', badge: '无 Vulkan 枚举', reason: '当前为 TCC 数据中心驱动模式，不暴露 Vulkan 枚举（更换含 Vulkan 的驱动/切 WDDM 后可用）' }
      }
      if (!matchesInv()) return { compatible: false, tone: 'warn', badge: '无 Vulkan 枚举', reason: '当前驱动没有 Vulkan 枚举（数据中心驱动需更换含 Vulkan 的驱动）' }
      return { compatible: true, tone: 'ok', badge: 'Vulkan 可用', reason: '' }
    }

    /** 统一设备显示名格式化（LLM / TTS / 多模态全面板共用，消除各模态口径分裂） */
    function formatDeviceLabel(raw) {
      let s = String(raw || '').trim()
      if (!s) return ''
      s = s.replace(/^GPU\d+\s*[·•-]\s*/i, '')
      s = s.replace(/^(NVIDIA|AMD\s+Radeon(?:\(TM\))?|Intel\(R\))\s+/i, '')
      s = s.replace(/\s+\d+(?:\.\d+)?\s*(?:GB?|GiB|MiB|MB)$/i, '')
      return s.trim() || String(raw || '').trim()
    }

    /** 统一模型目标/落卡设备解析（所有模态模型卡共用同一套规则） */
    function resolveModelDeviceTag({ runtimeDevice, resolvedLabel, cpuOnly, backend, devicePref, preferredGpu, computeBase, gpus, physGpus, backends }) {
      if (runtimeDevice) {
        const label = formatDeviceLabel(runtimeDevice.deviceName || runtimeDevice.deviceId || 'GPU')
        return { tone: runtimeDevice.onGpu === false ? 'warn' : 'neutral', text: label + (runtimeDevice.onGpu === false ? ' · CPU' : '') }
      }
      if (cpuOnly) return { tone: 'neutral', text: 'CPU' }
      const b = String(backend || '').toLowerCase()
      if (b === 'flm') return { tone: 'neutral', text: 'AMD NPU' }
      if (b === 'amd-hybrid') return { tone: 'neutral', text: 'NPU + iGPU' }
      const pref = String(devicePref || preferredGpu || '').trim().toLowerCase()
      if (pref === 'cpu') return { tone: 'neutral', text: 'CPU' }
      if (resolvedLabel) return { tone: 'neutral', text: formatDeviceLabel(resolvedLabel) }
      const base = b.includes('cuda') ? 'cuda'
        : (b.includes('rocm') || b.includes('hip')) ? 'rocm'
          : b.includes('vulkan') ? 'vulkan'
            : String(computeBase || '').trim().toLowerCase()
      const list = Array.isArray(gpus) ? gpus : []
      const compat = list.filter((g) => {
        if (!g) return false
        if (base === 'cuda') return isGpuNvidia(g)
        if (base === 'rocm') return isGpuAmd(g)
        if (base === 'vulkan') return evaluateGpuCompatibility(g, 'vulkan', backends, physGpus).compatible === true
        return true
      })
      if (compat.length) {
        if (pref && pref.includes(',')) {
          const parts = pref.split(',').map((p) => p.trim()).filter(Boolean)
          const hits = compat.filter((g, i) => parts.includes(String(g.index ?? i)))
          if (hits.length >= 2) return { tone: 'neutral', text: '双卡 · ' + hits.map((g) => formatDeviceLabel(g.displayName || g.name)).join(' + ') }
          if (hits.length === 1) return { tone: 'neutral', text: formatDeviceLabel(hits[0].displayName || hits[0].name) }
        }
        let picked = null
        if (pref && pref !== 'auto' && pref !== 'all') {
          picked = compat.find((g, i) => String(g.index ?? i) === pref || String(g.id || '').toLowerCase() === pref || String(g.name || '').toLowerCase().includes(pref))
        }
        if (!picked) picked = compat[0]
        if (picked && (picked.displayName || picked.name)) return { tone: 'neutral', text: formatDeviceLabel(picked.displayName || picked.name) }
      }
      const m = modeOf(b)
      return { tone: 'neutral', text: (m && m.device) || '自动' }
    }

    /* ----------------------------------------------------- primitives ---- */
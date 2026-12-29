/**
 * 多显卡：设备映射 / 指定卡绑定 / 启动后「实际落卡」核验（纯函数）。
 *
 * 背景：面板原来把多张卡拼成一行 `AMD Radeon RX 9070 XT / NVIDIA Tesla T4`，
 * 只挂一个「可用」标记。后端选路只拿得到
 * `devices: ['Vulkan0 AMD Radeon RX 9070 XT', 'CUDA1 NVIDIA Tesla T4']` 这种字符串，
 * 既不知道模型会落在哪张卡，也没法指定用哪张卡。
 *
 * 1.9.4：本文件保持「零依赖纯函数」的定位（被 client.js 与后端同时消费），
 * 所以显存容量归一在这里自带一份实现，而不是 import detect.mjs（会成环）。
 *
 * 为什么需要归一：系统读到的显存不是标称容量——Tesla 卡开 ECC 后固定少 1/16
 * （标称 16GB 报 15360 MiB），驱动保留区还会再吃一点。用户机器实测 `--list-devices`
 * 报 15359 MiB，直接 Math.round(15359/1024) = 15，界面就写成「15G」，
 * 但根本不存在 15G 的卡。用户当场指出，要求不能再出现。
 *
 * 做法：取误差最小的标准档位，误差 ≤15% 才认同；误差过大（真非标准容量）
 * 就按观测值报，不硬套档位。
 */

/** GPU 显存标准档位（MiB） */
const VRAM_STEPS_MB = Object.freeze([
  1024, 2048, 3072, 4096, 6144, 8192, 10240, 11264, 12288,
  16384, 20480, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072,
])

/**
 * 把观测到的显存（MiB）归一到标准容量档位（GB）。
 * @param {number} mb 观测值（可能被 ECC/保留区吃掉）
 * @returns {number} GB；无法判断返回 0
 */
export function vramCapacityGB(mb) {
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

/**
 * 本模块负责三件纯逻辑，不碰文件系统、不碰子进程、不碰网络：
 *   1. mapInventory / matchGpu：把后端探测出的设备串映射回 detect.mjs 的物理显卡；
 *   2. bindingEnv / bindingLabel：把「指定卡」翻译成子进程环境变量与展示文案；
 *   3. parseDeviceEvidence / compareBinding：从 llama-server 启动日志里提取实际落卡证据，
 *      与绑定做对比（证据不足时返回 null，不冤枉）。
 *
 * 重要语义：多卡不会把同一个模型自动切分到多张卡上——一次推理只占用一张卡；
 * 跨厂商（例如 AMD + NVIDIA）更不可能把同一模型切开。
 */

/* ------------------------------------------------------------ 对外常量 */

export const DEVICE_BACKENDS = ['llamacpp-vulkan', 'llamacpp-rocm', 'llamacpp-cuda']

/**
 * 每个后端「限制到某张卡」用的环境变量（ggml 通用），value 是该后端设备序号。
 * aliases 是同义变量，绑定时要一起写，兼容不同构建。
 */
export const BACKEND_ENV = Object.freeze({
  'llamacpp-cuda': Object.freeze({ var: 'CUDA_VISIBLE_DEVICES', prefix: 'CUDA', aliases: Object.freeze([]) }),
  'llamacpp-vulkan': Object.freeze({ var: 'GGML_VK_VISIBLE_DEVICES', prefix: 'Vulkan', aliases: Object.freeze([]) }),
  'llamacpp-rocm': Object.freeze({ var: 'HIP_VISIBLE_DEVICES', prefix: 'ROCm', aliases: Object.freeze(['ROCR_VISIBLE_DEVICES']) }),
})

/** 后端 → 面板展示名 */
const BACKEND_LABELS = Object.freeze({
  'llamacpp-vulkan': 'Vulkan',
  'llamacpp-rocm': 'ROCm (HIP)',
  'llamacpp-cuda': 'CUDA',
})

/** 设备串前缀（小写）→ 后端 id */
const PREFIX_BACKEND = Object.freeze({
  vulkan: 'llamacpp-vulkan',
  cuda: 'llamacpp-cuda',
  rocm: 'llamacpp-rocm',
  hip: 'llamacpp-rocm',
})

/** 设备串前缀（小写）→ 上报时保留的规范写法 */
const CANON_PREFIX = Object.freeze({ vulkan: 'Vulkan', cuda: 'CUDA', rocm: 'ROCm', hip: 'HIP' })

/** 后端 id → 日志里的设备族（ggml_cuda_init / ggml_vulkan 等） */
const FAMILY_KEY = Object.freeze({
  'llamacpp-vulkan': 'vulkan',
  'llamacpp-cuda': 'cuda',
  'llamacpp-rocm': 'rocm',
})
const FAMILY_BACKEND = Object.freeze({
  cuda: 'llamacpp-cuda',
  vulkan: 'llamacpp-vulkan',
  rocm: 'llamacpp-rocm',
})

/** 厂商展示名（警告文案用） */
const VENDOR_LABELS = Object.freeze({ nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', qualcomm: 'Qualcomm' })

/** 名字短于这个长度不参与包含匹配，避免 "AMD" / "NVIDIA" 这种厂商碎片误配 */
const MIN_MATCH_LEN = 4

/** `Vulkan0 AMD ...` / `CUDA1 NVIDIA ...` / `ROCm0 ...` / `HIP0 ...` */
const DEVICE_RE = /^\s*(vulkan|cuda|rocm|hip)\s*(\d{1,9})(?=\s|:|\/|$)\s*:?\s*([\s\S]*)$/i

/* -------------------------------------------------------------- 小工具 */

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 只接受 string / 非负安全整数，其余视为「没填」 */
function deviceIdText(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return ''
}

function isAutoId(value) {
  return value === '' || /^auto$/i.test(value) || value === '自动' || value === '自动选择'
}

/**
 * 1.9.108：**多设备绑定**（双卡均衡）。
 *
 * 用户场景：Tesla T10 换成带 Vulkan 的驱动后，Vulkan 后端能同时枚举到 AMD + NVIDIA
 * 两张卡；此时「绑哪张」不该只有二选一，还要能「两张一起用」。
 * 配置值形如 `Vulkan0,Vulkan1`（也容忍 `+` 分隔），拆成规范 id 数组；auto/空 → []。
 */
export function splitBindingIds(deviceId) {
  const raw = deviceIdText(deviceId)
  if (!raw || isAutoId(raw)) return []
  return raw.split(/[,+]/).map((x) => x.trim()).filter(Boolean)
}

/** 后端 id 只认 BACKEND_ENV 里的三个，其余返回 ''（不猜别名） */
function backendOf(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  return Object.hasOwn(BACKEND_ENV, id) ? id : ''
}

/** probeDevices 会带 `(16459 MiB, 15636 MiB free)` 这类显存尾巴，展示/匹配时去掉 */
function cleanDeviceName(value) {
  let s = String(value == null ? '' : value).trim()
  s = s.replace(/\s*\(\s*[\d.,]+\s*(?:MiB|MB|GiB|GB)\b[^)]*\)\s*$/i, '').trim()
  return s
}

/** `ggml_vulkan: 0 = XXX (AMD proprietary driver) | uma: 1` → `XXX` */
function cleanListingName(value) {
  let s = String(value == null ? '' : value).split('|')[0]
  // 去掉尾部 `(AMD proprietary driver)` 这类驱动说明，但保留 `(TM)` 等名字的一部分
  s = s.replace(/\s*\([^()]*\bdriver\b[^()]*\)\s*$/i, '')
  s = s.replace(/[,;\s]+$/, '')
  return cleanDeviceName(s)
}

/** 从 `using ...` 行剩余部分里取设备名；认 `: Name` / `(Name)` / 裸 Name */
function parseUsingName(rest) {
  let s = String(rest == null ? '' : rest).trim()
  if (!s) return ''
  /**
   * 1.9.79 修：现代 llama.cpp 会打 `using CUDA0 for GPU acceleration` 这类**说明性**
   * 尾巴（RE_USING 的第三组会把整段收进来）。不剥掉的话 deviceName 变成
   * "for GPU acceleration"，面板「实际落卡」显示 `CUDA0 · for GPU acceleration`，
   * compareBinding 的 reason 也会带上这句垃圾文案。这类尾巴后面没有设备名。
   */
  if (/^(for|as)\b/i.test(s)) return ''
  if (s[0] === '(') {
    const end = s.lastIndexOf(')')
    s = end > 1 ? s.slice(1, end) : s.slice(1)
  } else if (s[0] === ':') {
    s = s.slice(1)
  } else if (/^as\b/i.test(s)) {
    return '' // `using CUDA0 as primary device`：这里没有名字
  }
  s = s.split('|')[0].split(/\s+as\s+/i)[0].trim()
  s = s.replace(/[,;:]\s*$/, '').trim()
  return cleanDeviceName(s)
}

/* ------------------------------------------------------ 设备串解析/归一 */

/**
 * `'Vulkan0 AMD Radeon(TM) 8060S Graphics'`
 *   → `{ backend:'llamacpp-vulkan', id:'Vulkan0', ordinal:0, name:'AMD Radeon(TM) 8060S Graphics' }`
 * 不认识或脏输入返回 null。
 */
export function parseBackendDevice(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null
  // 设备串很短，截断只为防御异常输入
  const m = DEVICE_RE.exec(s.length > 400 ? s.slice(0, 400) : s)
  if (!m) return null
  const ordinal = Number(m[2])
  if (!Number.isSafeInteger(ordinal)) return null
  const key = m[1].toLowerCase()
  return {
    backend: PREFIX_BACKEND[key],
    id: `${CANON_PREFIX[key]}${ordinal}`,
    ordinal,
    name: cleanDeviceName(m[3]),
  }
}

/**
 * 名称归一：去 (TM)/(R)/®/™、全角括号、连续空白、首尾空白，最后小写。
 * 保留中文与型号（`AMD Radeon(TM) 8060S Graphics` ≡ `AMD Radeon 8060S Graphics`）。
 */
export function normalizeName(s) {
  if (s == null) return ''
  let out = String(s).slice(0, 400)
  if (!out) return ''
  out = out.replace(/（/g, '(').replace(/）/g, ')')
  out = out.replace(/\(\s*(?:tm|r)\s*\)/gi, ' ').replace(/[®™©]/g, ' ')
  out = out.replace(/\s+/g, ' ').trim().toLowerCase()
  return out
}

/**
 * 只凭卡名判断厂商（1.9.1）。
 *
 * 为什么需要：`detect.mjs` 正常会走 `VEN_xxxx` 这种更硬的证据，但实测有机器
 * （测试机）的 `Win32_VideoController` 返回 `Vendor: 空`；此时若下游
 * 用 `!!g.vendor` 过滤「真卡」，就会把 AMD RX 9070 XT 与 NVIDIA Tesla T4 两张
 * 真卡一起丢掉，面板的分卡行消失、绑定下拉框却仍列出设备号，自相矛盾。
 *
 * 这里只做**名字层面**的保守识别：命中已知品牌词才返回厂商，否则返回空串
 * （保持「认不出就是认不出」，不硬猜）。虚拟卡的过滤由 `virtual` 标志负责，
 * 与本函数无关。
 */
export function vendorFromNameOnly(name) {
  const n = normalizeName(name)
  if (!n) return ''
  if (/nvidia|geforce|quadro|\btesla\b|\brtx\b|\bgtx\b/.test(n)) return 'nvidia'
  if (/\bamd\b|radeon|firepro|instinct|\batii?\b/.test(n)) return 'amd'
  if (/\bintel\b|\barc\b|iris|uhd graphics|hd graphics/.test(n)) return 'intel'
  if (/qualcomm|adreno|snapdragon/.test(n)) return 'qualcomm'
  return ''
}

/**
 * 设备串 ↔ 物理卡匹配：返回 gpu 下标或 null。
 * 只做归一化后的包含 / 反包含 / 全等匹配，**不猜**；虚拟卡不参与。
 *
 * 1.9.1：名字匹配失败时加一层**受控的序号回退**。
 * 背景（用户截图）：WMI 报 `AMD Radeon RX 9070 XT`、`--list-devices` 报
 * `Vulkan0 AMD Radeon(TM) RX 9070 XT`，名字本该能匹配；但一旦两个来源的名字出现
 * 型号后缀差异（`RX 9070 XT` vs `RX 9070 XT 16GB`）、或 WMI 拿到的是 OEM 精简名，
 * 就会匹配失败，面板于是显示「这张卡没有出现在任何已安装 llama.cpp 后端的设备列表里」——
 * 可是同一张卡在绑定下拉框里明明列着，用户看到的自相矛盾就是这么来的。
 *
 * 回退条件很严（宁可认不出，也不认错卡）：
 *   - 后端只报了一张卡（devices.length === 1，序号必然是 0）；
 *   - 物理卡里只有一张非虚拟卡（否则无法确定是哪张）；
 *   - 该卡厂商非空、且设备名与该卡名至少有厂商级重合（如都含 amd/radeon/nvidia）。
 * 满足才把设备归给这张唯一的卡，并在 `matchVia` 里标明是序号回退，供面板如实展示。
 */
export function matchGpu(device, gpus) {
  const hit = matchGpuByName(device, gpus)
  if (hit !== null) return hit
  const family = matchGpuByFamily(device, gpus)
  if (family !== null) return family
  return matchGpuBySoleCard(device, gpus)
}

/**
 * 型号族回退：`Tesla T10`（驱动报的）↔ `Tesla T4`（WMI 报的）。
 *
 * 兼容性安装场景（用户对端实测：卡本体是 T10，装的是 T4 兼容驱动）会让两个来源
 * 报出**不同型号**，整串既不相等也不互相包含，`matchGpuByName` 必然失败。
 * 结果是面板说「这张卡没被后端报成设备」，可绑定下拉框里 CUDA0 明明在。
 *
 * 判定很严（宁可认不出，也不认错卡）：
 *   1. 分型号族（tesla / quadro / geforce / instinct / firepro / radeon）；
 *   2. 设备与该卡同族；
 *   3. **该族里只有一张物理卡**（有多张就说不清是哪张，不猜）。
 */
function matchGpuByFamily(device, gpus) {
  if (typeof device !== 'string') return null
  const parsed = parseBackendDevice(device)
  const name = normalizeName(parsed ? parsed.name : device)
  if (!name) return null
  const familyOf = (s) => {
    const w = String(s || '').replace(/^nvidia\s+/, '')
    if (/\btesla\b/.test(w)) return 'tesla'
    if (/\bquadro\b/.test(w)) return 'quadro'
    if (/\bgeforce\b/.test(w) || /\brtx\b/.test(w) || /\bgtx\b/.test(w)) return 'geforce'
    if (/\binstinct\b/.test(w)) return 'instinct'
    if (/\bfirepro\b/.test(w)) return 'firepro'
    if (/\bradeon\b/.test(w)) return 'radeon'
    return ''
  }
  const want = familyOf(name)
  if (!want) return null
  const list = Array.isArray(gpus) ? gpus : []
  const hits = []
  for (let i = 0; i < list.length; i += 1) {
    const gpu = list[i]
    if (!gpu || typeof gpu !== 'object' || gpu.virtual === true) continue
    const gname = normalizeName(gpu.name)
    if (!gname) continue
    if (familyOf(gname) === want) hits.push(i)
  }
  // 同族唯一才认；多张同族卡无法区分，返回 null 让上层如实说「认不出」
  return hits.length === 1 ? hits[0] : null
}

/** 纯名字匹配（原来那套），失败返回 null */
function matchGpuByName(device, gpus) {
  if (typeof device !== 'string') return null
  // 设备串带后端前缀时只拿 name 部分匹配；不带前缀就整串当名字
  const parsed = parseBackendDevice(device)
  const name = normalizeName(parsed ? parsed.name : device)
  if (!name || name.length < MIN_MATCH_LEN) return null
  const list = Array.isArray(gpus) ? gpus : []
  let best = null
  for (let i = 0; i < list.length; i += 1) {
    const gpu = list[i]
    if (!gpu || typeof gpu !== 'object') continue
    if (gpu.virtual === true) continue // 虚拟显示器 / 远控卡不参与匹配
    const gname = normalizeName(gpu.name)
    if (!gname || gname.length < MIN_MATCH_LEN) continue
    let score = 0
    if (gname === name) score = 3
    else if (name.includes(gname)) score = 2 // 设备名比物理卡名更长
    else if (gname.includes(name)) score = 1 // 反过来包含（型号简写）
    if (!score) continue
    const overlap = Math.min(name.length, gname.length)
    if (!best || score > best.score || (score === best.score && overlap > best.overlap)) {
      best = { index: i, score, overlap }
    }
  }
  return best ? best.index : null
}

/** 该卡是不是「唯一一张非虚拟卡」时，把唯一设备归给它（严格条件下才做） */
function matchGpuBySoleCard(device, gpus) {
  if (typeof device !== 'string') return null
  const list = Array.isArray(gpus) ? gpus : []
  const real = []
  for (let i = 0; i < list.length; i += 1) {
    const gpu = list[i]
    if (!gpu || typeof gpu !== 'object') continue
    if (gpu.virtual === true) continue
    real.push({ index: i, gpu })
  }
  // 只有一张卡才没有歧义
  if (real.length !== 1) return null
  const gpu = real[0].gpu
  const vendor = String(gpu.vendor || '').trim().toLowerCase() || vendorFromNameOnly(gpu.name)
  // vendor 必须是已知厂商：空 vendor 的卡（基础显示适配器/半识别设备）不能靠回退认领，
  // 否则 `gname.includes('')` 恒真，会把「Microsoft Basic Display Adapter」错配给唯一真卡。
  if (!VENDOR_LABELS[vendor]) return null
  const dname = normalizeName((parseBackendDevice(device) || {}).name || device)
  if (!dname) return null
  // 设备名必须真的提到该厂商（amd / nvidia / intel / qualcomm），
  // 或其型号名与卡名有实质重合；否则不认。
  const gname = normalizeName(gpu.name)
  const vendorMentioned = dname.includes(vendor) || dname.includes(VENDOR_LABELS[vendor].toLowerCase())
  const modelWords = gname.split(' ').filter((w) => w.length >= 3)
  const modelHit = modelWords.length > 0 && modelWords.some((w) => dname.includes(w))
  if (!vendorMentioned) return null
  // 厂商提到了但型号完全对不上时也拒绝（例如把 NVIDIA 卡归给唯一的 AMD 卡）
  if (!modelHit && vendorMentioned) {
    // 型号名字里没有一个是设备名的一部分：只在设备名里也没提别的厂商时才接受厂商级回退
    const otherVendor = Object.keys(VENDOR_LABELS).some((v) => v !== vendor && dname.includes(v))
    if (otherVendor) return null
  }
  return real[0].index
}

/* --------------------------------------------------------- 设备清点 */

/**
 * 后端设备清点 → 面板结构：每张物理卡上有哪些设备、每个后端有哪些设备、告警。
 *
 * @param {{gpus?: Array, inventory?: Array, nvidiaDriverModels?: Array}} input
 *   gpus: detect.mjs 的 gpus（可能含 virtual）
 *   inventory: [{ backend, exe, devices: string[], error?: string }]
 *   nvidiaDriverModels: detectNvidiaDriverModels() 结果（含 ECC 状态）
 */
export function mapInventory(input) {
  const src = isPlainObject(input) ? input : {}
  const gpus = Array.isArray(src.gpus) ? src.gpus : []
  const inventory = Array.isArray(src.inventory) ? src.inventory : []
  const nvModels = Array.isArray(src.nvidiaDriverModels) ? src.nvidiaDriverModels : []
  // 1.9.15：型号冲突（驱动 INF 报 T4、PCI 设备号其实是 T10）的裁决结果。
  // 之前只有 fillMissingDevices 用得到，正常显示的卡拿不到 → 界面标题一直显示驱动自称的 T4。
  const nvMismatch = Array.isArray(src.nvidiaModelMismatch) ? src.nvidiaModelMismatch : []
  const nvidiaCount = gpus.filter((g) => {
    const o = isPlainObject(g) ? g : {}
    const v = (typeof o.vendor === 'string' ? o.vendor.trim().toLowerCase() : '') ||
      vendorFromNameOnly(typeof o.name === 'string' ? o.name : '')
    return v === 'nvidia' && o.virtual !== true
  }).length

  const mappedGpus = gpus.map((gpu, index) => {
    const g = isPlainObject(gpu) ? gpu : {}
    const vram = Number(g.vramMB)
    const name = typeof g.name === 'string' ? g.name : ''
    const rawVendor = typeof g.vendor === 'string' ? g.vendor.trim().toLowerCase() : ''
    // 1.9.1：vendor 为空时从卡名补判，**不要因此把真卡丢掉**。
    // 用户截图里的机器（测试机，AMD RX 9070 XT + NVIDIA Tesla T4）WMI 的
    // Win32_VideoController 报 `Vendor: (空)`；下游 `realGpus` 过滤 `!!g.vendor` 会把
    // 两张真卡一起扔掉，于是「引擎与硬件」的分卡行整个消失，而绑定下拉框（读
    // --list-devices 的 deviceInventory）里 Vulkan0 还在 —— 面板自相矛盾就是这么来的。
    const vendor = rawVendor || vendorFromNameOnly(name)
    // 1.9.4：vramMB 是观测值（可能被 ECC 吃掉，如 16G 卡报 15360）；
    // vramGB 是归一后的标称容量。面板显示必须用 vramGB，否则会出现「15G」这种
    // 不存在的规格。没给 vramGB 就由 vramMB 现算，不依赖上游是否升级。
    const vramGBRaw = Number(g.vramGB)
    // 1.9.5：ECC 状态。显存「少 1G」的直接原因就是 ECC 校验区吃掉 1/16，
    // 把 ECC 状态挂到卡上，面板才能显示「16 GB · ECC ON」，让用户一眼看出
    // 为什么可用显存不是满的。只有 NVIDIA 卡有 ECC 概念；匹配不到保持 null。
    let eccSupported = null
    let eccEnabled = null
    let eccPending = null
    let driverModel = typeof g.driverModel === 'string' ? g.driverModel.toUpperCase() : ''
    // 1.9.15：型号冲突（驱动型号 ≠ 实际型号）的裁决结果，挂到正常显示的卡上
    let modelMismatch = null
    if (vendor === 'nvidia' && nvModels.length) {
      const gnorm = normalizeName(name)
      // 型号族：兼容性安装会让两个来源报不同型号（WMI 报 `Tesla T4`、nvidia-smi 报
      // `Tesla T10`），后缀对不上，但同属 Tesla 族。因此先按「族」匹配，
      // 只有在同族多卡（如两块 Tesla）时才继续比后缀，避免 ECC 状态串到别张卡。
      const familyOf = (s) => {
        const w = s.replace(/^nvidia\s+/, '')
        if (/\btesla\b/.test(w)) return 'tesla'
        if (/\bquadro\b/.test(w)) return 'quadro'
        if (/\bgeforce\b/.test(w) || /\brtx\b/.test(w) || /\bgtx\b/.test(w)) return 'geforce'
        return ''
      }
      const suffixOf = (s) => {
        const words = s.replace(/^nvidia\s+/, '').split(' ').filter(Boolean)
        return words.length ? words[words.length - 1] : ''
      }
      const familyOfThis = familyOf(gnorm)
      const familyHits = nvModels.filter((m) => {
        const mn = normalizeName(m && m.name)
        if (!mn) return false
        if (mn === gnorm || gnorm.includes(mn) || mn.includes(gnorm)) return true
        const f = familyOf(mn)
        return !!familyOfThis && f === familyOfThis
      })
      // 同族唯一 → 直接认；同族多张 → 再用后缀精确挑，挑不到就不猜（保持 null）
      let hit = null
      if (familyHits.length === 1) hit = familyHits[0]
      else if (familyHits.length > 1) {
        hit = familyHits.find((m) => suffixOf(normalizeName(m && m.name)) === suffixOf(gnorm)) || null
      }
      if (!hit && nvidiaCount === 1 && nvModels.length === 1) hit = nvModels[0]
      if (hit && typeof hit.driverModel === 'string' && hit.driverModel) {
        driverModel = hit.driverModel.toUpperCase()
      }
      if (hit && typeof hit.eccEnabled === 'boolean') {
        eccSupported = true
        eccEnabled = hit.eccEnabled
        // 改了 ECC 但没重启时 current ≠ pending，界面要提示「重启后生效」
        eccPending = typeof hit.eccPending === 'boolean' ? hit.eccPending : null
      }
      // 1.9.15：型号冲突也挂到**正常显示的卡**上。
      // 旧实现只把 modelMismatch 放进 `missing`（后端枚举不到这张卡时才用），
      // 于是对端「引擎与硬件」明明有 PCI 裁决结果是 T10，卡片标题却还是显示驱动自称的
      // `NVIDIA Tesla T4` —— 用户明确反馈「1.9.14 引擎与硬件一栏依旧显示 T4」。
      // 这里按 **busId 精确配对**取裁决结果（不再按型号名猜）。
      const mmHit = (() => {
        if (!nvMismatch.length) return null
        const bus = String(g.busId || '')
        if (bus) return nvMismatch.find((m) => String((m && m.busId) || '') === bus) || null
        return (nvidiaCount === 1 && nvMismatch.length === 1) ? nvMismatch[0] : null
      })()
      if (mmHit) {
        modelMismatch = {
          reported: mmHit.windowsName,
          detected: mmHit.smiName,
          authoritative: mmHit.authoritative,
          pciDevice: mmHit.pciDevice,
          source: mmHit.source,
        }
      }
    }
    return {
      index,
      name,
      // 1.9.15：有 PCI 裁决结果时，**标题直接显示正确型号**（T10），
      // 驱动自称的名字放进去重说明，而不是让用户对着 T4 的标题猜。
      displayName: modelMismatch ? modelMismatch.authoritative : name,
      modelMismatch,
      vendor,
      driver: typeof g.driver === 'string' ? g.driver : '',
      driverModel,
      vramMB: Number.isFinite(vram) ? Math.max(0, Math.round(vram)) : 0,
      vramGB: Number.isFinite(vramGBRaw) && vramGBRaw > 0
        ? Math.round(vramGBRaw)
        : vramCapacityGB(Number.isFinite(vram) ? vram : 0),
      // 1.9.5：null = 这块卡没有 ECC 功能（或无 nvidia-smi）；true/false = ECC 开/关
      eccSupported,
      eccEnabled,
      // 与 eccEnabled 不同 = 改了 ECC 还没重启，显存还得等重启才释放
      eccPending,
      virtual: g.virtual === true,
      /**
       * 1.9.79 修：把核显/共享显存的三个字段**透传**出去。
       *
       * detectHardware() 早就产出了 integrated / vramShared / vramNote（1.9.14 的修复），
       * 但 mapInventory 重建对象时把它们丢了 —— client.js 读 `g.vramShared` 永远是
       * undefined，于是核显显示成「显存 16 GB」却不带「（共享）」，vramNote 那句解释
       * 也永远为空。用户会以为这是独占 16 GB，正是 1.9.14 要消灭的误读。
       */
      integrated: g.integrated === true,
      vramShared: g.vramShared === true,
      vramNote: typeof g.vramNote === 'string' ? g.vramNote : '',
      // 1.9.15：把 PCI 位置与设备号透传给界面/日志。
      // 型号裁决（T10 vs T4）就是靠它精确配对的；不透传的话，
      // 多卡机器上只能退回「唯一卡才敢认」，否则会张冠李戴。
      busId: typeof g.busId === 'string' ? g.busId : '',
      pciDevice: typeof g.pciDevice === 'string' ? g.pciDevice : '',
      devices: [],
    }
  })

  const backends = []
  const warnings = []
  const unmatched = []

  for (const rawEntry of inventory) {
    if (!isPlainObject(rawEntry)) continue
    const backend = typeof rawEntry.backend === 'string' ? rawEntry.backend : ''
    const label = BACKEND_LABELS[backend] || backend || '未知后端'
    const error = rawEntry.error == null ? '' : String(rawEntry.error).slice(0, 300)
    const rawDevices = Array.isArray(rawEntry.devices) ? rawEntry.devices : []
    const devices = []
    const seen = new Set()
    for (const rawDevice of rawDevices) {
      const parsed = parseBackendDevice(rawDevice)
      if (!parsed) continue
      // 同一后端重复上报同一 id 时只留第一条，避免面板重复
      if (seen.has(parsed.id)) continue
      seen.add(parsed.id)
      const gpuIndex = matchGpu(rawDevice, gpus)
      const matched = gpuIndex !== null && !!mappedGpus[gpuIndex]
      devices.push({ id: parsed.id, ordinal: parsed.ordinal, name: parsed.name, gpuIndex: matched ? gpuIndex : null, matched })
      if (matched) {
        mappedGpus[gpuIndex].devices.push({ backend, id: parsed.id, ordinal: parsed.ordinal, matched: true })
      } else {
        unmatched.push({ backend, id: parsed.id, name: parsed.name })
      }
    }
    backends.push({ backend, label, devices, error })
  }

  const realGpus = mappedGpus.filter((g) => !g.virtual && !!g.vendor)
  const virtualCount = mappedGpus.filter((g) => g.virtual).length
  const vendors = []
  for (const g of realGpus) {
    if (!vendors.includes(g.vendor)) vendors.push(g.vendor)
  }
  const multiVendor = vendors.length > 1

  // 1.9.1：给每张卡一句「为什么没有设备号」的可读原因。
  // 用户截图里的自相矛盾就出在这里：卡在一处显示「没有出现在任何已安装 llama.cpp 后端的设备列表里」，
  // 另一处绑定下拉框却列着 Vulkan0 —— 因为两张卡里只有一张被后端认到，另一张的文案却是笼统的否定句。
  // 真实原因只有三种：后端没装、装了但没看到这张卡、看到了但归给了别的卡。分别说清楚。
  const installedBackends = backends.filter((b) => !/未安装/.test(b.error || ''))
  const notInstalledBackends = backends.filter((b) => /未安装/.test(b.error || ''))
  for (const g of mappedGpus) {
    if (g.virtual || !g.vendor) continue
    if (g.devices.length) { g.noDeviceReason = ''; continue }
    const vendorLabel = VENDOR_LABELS[g.vendor] || g.vendor
    if (!installedBackends.length) {
      g.noDeviceReason = `尚未安装任何 llama.cpp 后端运行时，装好后这里会显示该卡对应的设备号`
    } else if (notInstalledBackends.length && !installedBackends.some((b) => DEVICE_BACKENDS.includes(b.backend))) {
      g.noDeviceReason = `已安装的后端都没识别到这张卡（${vendorLabel}）；装一个对应厂商的后端（${vendorLabel === 'NVIDIA' ? 'CUDA' : 'ROCm'}）或试 Vulkan`
    } else {
      // 1.9.9：用户要求删掉「已识别的设备是 Vulkan0（Vulkan） / CUDA0（CUDA）」这段。
      // 那种「列举所有已识别设备」的解释对本卡毫无帮助，反而让卡片很啰嗦；
      // 面板上每张卡一行、有设备号就只显示设备号，没设备号时一句话说清原因即可。
      g.noDeviceReason = `当前已装后端没有把这张卡报成设备`
    }
  }

  const vendorText = (v) => VENDOR_LABELS[v] || v

  if (multiVendor) {
    warnings.push(`检测到 ${vendors.map(vendorText).join(' 与 ')} ${vendors.length === 2 ? '两种' : '多种'}显卡：一次推理只会占用其中一张卡，跨厂商不能切分同一模型`)
  } else if (realGpus.length > 1) {
    warnings.push(`本机有 ${realGpus.length} 张可用显卡：一次推理只会占用其中一张卡，可用「指定卡」让不同模型分别绑卡`)
  }
  if (virtualCount > 0) {
    warnings.push(`已折叠 ${virtualCount} 个虚拟显卡/虚拟显示器：它们不参与推理，也不会被绑定`)
  }
  if (unmatched.length) {
    const names = unmatched.slice(0, 3).map((d) => `${d.id}${d.name ? ' ' + d.name : ''}`).join('、')
    const more = unmatched.length > 3 ? ` 等 ${unmatched.length} 个` : ''
    warnings.push(`后端报告的设备 ${names}${more} 未在物理显卡列表里找到：不会自动绑定，请手动确认`)
  }

  return {
    gpus: mappedGpus,
    backends,
    realCount: realGpus.length,
    virtualCount,
    multiVendor,
    vendors,
    warnings,
  }
}

/* ------------------------------------------------------------ 指定卡绑定 */

/** 把 backend + deviceId 解析成 { backend, id, ordinal, name }；不合法返回 null */
function parseBoundDevice(backend, deviceId) {
  const b = backendOf(backend)
  if (!b) return null
  const raw = deviceIdText(deviceId)
  if (!raw || isAutoId(raw)) return null
  // 面板也可能直接存序号（'1'）
  if (/^\d{1,9}$/.test(raw)) {
    const ordinal = Number(raw)
    if (!Number.isSafeInteger(ordinal)) return null
    return { backend: b, id: `${BACKEND_ENV[b].prefix}${ordinal}`, ordinal, name: '' }
  }
  const parsed = parseBackendDevice(raw)
  if (!parsed) return null
  // 前缀与后端必须一致：把 Vulkan0 绑到 CUDA 后端属于脏配置，宁可不绑也不猜
  if (parsed.backend !== b) return null
  return parsed
}

/**
 * 绑定 → 子进程环境。deviceId 为 ''/'auto'/未知/跨后端 → {}；
 * 否则返回 `{ [varName]: String(ordinal), ...(aliases 同名) }`。
 */
export function bindingEnv(backend, deviceId) {
  const b = backendOf(backend)
  if (!b) return {}
  const ids = splitBindingIds(deviceId)
  if (!ids.length) return {}
  const spec = BACKEND_ENV[b]
  /**
   * 1.9.108：多设备 → `GGML_VK_VISIBLE_DEVICES=0,1`（ggml 的 *_VISIBLE_DEVICES 都是逗号列表）。
   * 任何一段前缀与后端对不上（把 Vulkan0 填给 CUDA）就整体不绑 —— 宁可不绑也不猜。
   */
  const ordinals = []
  for (const id of ids) {
    // parseBoundDevice 兼容「面板直接存裸序号」（'1' → CUDA1）
    const parsed = parseBoundDevice(b, id)
    if (!parsed) return {}
    ordinals.push(parsed.ordinal)
  }
  const value = ordinals.join(',')
  const env = { [spec.var]: value }
  for (const alias of spec.aliases) env[alias] = value
  return env
}

/**
 * 展示用绑定文案：`'CUDA0 · Tesla T4'`；auto/空 → `'自动（由驱动决定）'`。
 * deviceId 可以是面板存的设备串（`CUDA0 Tesla T4`）也可以只是 id（`CUDA0`）。
 */
export function bindingLabel(backend, deviceId) {
  const rawBe = String(backend || '').trim().toLowerCase()
  const ids = splitBindingIds(deviceId)
  if (!ids.length) return '自动（由驱动决定）'
  if (rawBe === 'strata' || rawBe.startsWith('strata-')) {
    const nums = ids.map((id) => {
      const m = /^(?:gpu)?(\d+)$/i.exec(String(id || '').trim())
      return m ? `GPU${m[1]}` : ''
    }).filter(Boolean)
    if (!nums.length) return '自动（由驱动决定）'
    return nums.length === 1 ? `Strata · ${nums[0]}` : `Strata · ${nums.join(' + ')}`
  }
  const b = backendOf(backend)
  const parsed = []
  for (const id of ids) {
    // 同 bindingEnv：裸序号（'1'）按后端补前缀
    const p = parseBoundDevice(b, id)
    // 后端对不上或设备串不认识：按「自动」展示，避免面板假装绑上了
    if (!p) return '自动（由驱动决定）'
    parsed.push(p)
  }
  if (parsed.length === 1) {
    const p = parsed[0]
    return p.name ? `${p.id} · ${p.name.slice(0, 80)}` : p.id
  }
  return parsed.map((p) => p.id).join(' + ') + '（双卡均衡）'
}

/* ---------------------------------------------- Strata 后端切换：显卡绑定迁移 */

/** Strata 变体 → 它要求的物理显卡厂商（与 strata launch --backend 映射一致）。 */
const STRATA_VARIANT_VENDOR = Object.freeze({
  'strata-cuda': 'nvidia',
  'strata-hip': 'amd',
  'strata-sycl': 'intel',
})

/**
 * 切换 Strata 后端变体时，把 deviceBinding.strata 的物理卡序号对齐到目标厂商。
 *
 * 为什么必须做：Strata 的 `--backend` 来自槽位 backend（cuda→nvidia / hip→amd / sycl→intel），
 * 而 `--gpu` 是**物理卡序号**且由共享的 deviceBinding.strata 提供；绑定不随框架切换时，
 * 从 NVIDIA 的 strata-cuda 切到 AMD 的 strata-hip 仍会带 `--backend amd --gpu 1`（1 是 NVIDIA 卡）。
 *
 * 规则：
 *   - 未绑定（空/auto）保持自动，不强行指定；
 *   - 当前绑定已指向目标厂商的物理卡 → 原样保留；
 *   - 当前绑定指向别的厂商/无效序号 → 改绑到第一张目标厂商的物理卡；
 *   - 没有目标厂商的卡 → 清空为自动（宁可不传 --gpu，也不把错误厂商的卡号传给引擎）；
 *   - 拿不到硬件清单 / 非 Strata 变体 → 不改，避免探测失败时误清用户绑定。
 *
 * @param {Record<string,string>|undefined} deviceBinding 配置里的设备绑定
 * @param {string} backend 目标 Strata 变体（strata-cuda / strata-hip / strata-sycl）
 * @param {Array<{vendor?:string, virtual?:boolean}>} gpus detectHardware().gpus（物理下标 = 数组下标）
 * @returns {{binding:Record<string,string>, changed:boolean, from:string, to:string, reason?:string}}
 */
export function alignStrataDeviceBinding(deviceBinding, backend, gpus) {
  const prev = isPlainObject(deviceBinding) ? deviceBinding : {}
  const raw = String(prev.strata || '').trim()
  const wantVendor = STRATA_VARIANT_VENDOR[String(backend || '').trim()]
  const unchanged = { binding: prev, changed: false, from: raw, to: raw }
  if (!wantVendor || !raw || /^(?:auto|none|off)$/i.test(raw)) return unchanged
  const list = Array.isArray(gpus) ? gpus : []
  if (!list.length) return unchanged
  const vendorOf = (g) => String((g && g.vendor) || '').trim().toLowerCase() || vendorFromNameOnly(g && g.name)
  const valid = (g) => !!g && typeof g === 'object' && g.virtual !== true && !!vendorOf(g)
  const idx = /^\d+$/.test(raw) ? Number(raw) : NaN
  const current = Number.isInteger(idx) && idx >= 0 && idx < list.length ? list[idx] : null
  if (valid(current) && vendorOf(current) === wantVendor) return unchanged
  const targetIndex = list.findIndex((g) => valid(g) && vendorOf(g) === wantVendor)
  const to = targetIndex >= 0 ? String(targetIndex) : ''
  if (to === raw) return unchanged
  return {
    binding: { ...prev, strata: to },
    changed: true,
    from: raw,
    to,
    reason: targetIndex >= 0 ? 'vendor-mismatch' : 'no-compatible-gpu',
  }
}

/* ------------------------------------------------- 启动日志：实际落卡证据 */

const RE_USING = /\busing\s+(?:device\s+)?(vulkan|cuda|rocm|hip)\s*(\d{1,9})\b([^\r\n]*)$/i
const RE_ACCEL = /using\s+(vulkan|cuda|rocm|hip)\s+for\s+gpu/i
const RE_INIT = /ggml_(?:cuda|hip)_init:\s*found\s+(\d{1,3})\s+(cuda|rocm)\s+devices?/i
const RE_VULKAN_FOUND = /ggml_vulkan:\s*found\s+(\d{1,3})\s+vulkan\s+devices?/i
const RE_VULKAN_ITEM = /ggml_vulkan:\s*(\d{1,3})\s*=\s*([^\r\n]{1,240})/i
const RE_DEVICE = /^\s*Device\s+(\d{1,3})\s*:\s*([^,\r\n]{1,160})/i
const RE_OFFLOADED = /offloaded\s+(\d{1,4})\s*\/\s*(\d{1,4})\s+layers?\s+to\s+gpu/i
const RE_REPEATING = /offloading\s+(\d{1,4})\s+repeating\s+layers?\s+to\s+gpu/i
const RE_OUTPUT_LAYER = /offloading\s+output\s+layer\s+to\s+gpu/i

function pickExplicit(list, hint) {
  if (!list.length) return null
  if (hint) {
    const hit = list.find((x) => x.backend === hint)
    if (hit) return hit
  }
  return list[0]
}

function pickBackendFromCounts(counts) {
  // 混合日志里优先「找到了 >0 张卡」的后端；0 张的后端可能只是别的构建顺带打的一行
  for (const key of ['cuda', 'vulkan', 'rocm']) {
    if (counts[key] !== null && counts[key] > 0) return FAMILY_BACKEND[key]
  }
  for (const key of ['cuda', 'vulkan', 'rocm']) {
    if (counts[key] !== null) return FAMILY_BACKEND[key]
  }
  return ''
}

/**
 * 从 llama-server 的 stdout/stderr 文本提取「实际落卡」证据。纯文本解析，不抛错。
 *
 * 覆盖（大小写不敏感、跨行、多后端混排都能处理）：
 *   - `using device CUDA0: Tesla T4` / `using CUDA0 (Tesla T4)` / `using device Vulkan0`
 *   - `ggml_cuda_init: found 1 CUDA devices` + `Device 0: Tesla T4, compute capability 7.5`
 *   - `ggml_vulkan: Found 2 Vulkan devices:` + `ggml_vulkan: 0 = ...` / `ggml_vulkan: 1 = ...`
 *   - `ggml_cuda_init: found N ROCm devices` + `using HIP0`（ROCm 走 HIP）
 *   - `load_tensors: offloaded 33/33 layers to GPU` → onGpu:true
 *   - `load_tensors: offloading 0 repeating layers to GPU` → onGpu:false
 */
export function parseDeviceEvidence(text) {
  const neutral = {
    backend: '',
    deviceId: '',
    deviceName: '',
    onGpu: null,
    offloaded: null,
    total: null,
    evidence: [],
  }

  let raw = ''
  try {
    if (typeof text === 'string') raw = text
    else if (text == null) raw = ''
    else raw = String(text)
  } catch {
    raw = ''
  }
  if (!raw) return neutral
  // 日志偶尔会很大，截断只为防御；设备证据通常都在开头几十行
  raw = raw.slice(0, 1000000)

  const counts = { cuda: null, vulkan: null, rocm: null }
  const listings = { cuda: {}, vulkan: {}, rocm: {} }
  const explicitList = []
  let cudaKind = 'cuda'
  let backendHint = ''
  let offloaded = null
  let total = null
  let repeating = null
  let outputLayer = false

  const evidence = []
  const seen = new Set()
  const pushEvidence = (line, weight) => {
    const clean = String(line == null ? '' : line).replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    evidence.push({ line: clean, weight, order: evidence.length })
  }

  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue

    // 明确写了「用哪个设备」：优先级最高
    const using = RE_USING.exec(line)
    if (using) {
      const key = using[1].toLowerCase()
      const ordinal = Number(using[2])
      if (Number.isSafeInteger(ordinal)) {
        explicitList.push({
          backend: PREFIX_BACKEND[key],
          deviceId: `${CANON_PREFIX[key]}${ordinal}`,
          ordinal,
          name: parseUsingName(using[3]),
        })
      }
      pushEvidence(line, 0)
    }

    const accel = RE_ACCEL.exec(line)
    if (accel) {
      if (!backendHint) backendHint = PREFIX_BACKEND[accel[1].toLowerCase()]
      pushEvidence(line, 1)
    }

    const init = RE_INIT.exec(line)
    if (init) {
      const kind = init[2].toLowerCase()
      counts[kind] = Number(init[1])
      cudaKind = kind // 后面的 `Device N:` 行归属这个后端
      pushEvidence(line, 2)
    }

    const vkFound = RE_VULKAN_FOUND.exec(line)
    if (vkFound) {
      counts.vulkan = Number(vkFound[1])
      pushEvidence(line, 2)
    }

    const vkItem = RE_VULKAN_ITEM.exec(line)
    if (vkItem) {
      const ordinal = Number(vkItem[1])
      listings.vulkan[ordinal] = cleanListingName(vkItem[2])
      pushEvidence(line, 2)
    }

    const dev = RE_DEVICE.exec(line)
    if (dev) {
      const ordinal = Number(dev[1])
      listings[cudaKind][ordinal] = cleanDeviceName(dev[2])
      pushEvidence(line, 2)
    }

    const off = RE_OFFLOADED.exec(line)
    if (off) {
      offloaded = Number(off[1])
      total = Number(off[2])
      pushEvidence(line, 0)
    }
    const rep = RE_REPEATING.exec(line)
    if (rep) {
      repeating = Number(rep[1])
      pushEvidence(line, 0)
    }
    if (RE_OUTPUT_LAYER.test(line)) {
      outputLayer = true
      pushEvidence(line, 0)
    }
  }

  const explicit = pickExplicit(explicitList, backendHint)
  const backend = explicit ? explicit.backend : (backendHint || pickBackendFromCounts(counts))
  let deviceId = explicit ? explicit.deviceId : ''
  let deviceName = explicit ? explicit.name : ''

  // 只有一张该后端的卡时，才能确定设备序号是 0
  if (!deviceId && backend) {
    const key = FAMILY_KEY[backend]
    if (counts[key] === 1) {
      deviceId = `${BACKEND_ENV[backend].prefix}0`
      deviceName = listings[key][0] || ''
    }
  }
  // `using device Vulkan1` 没写名字时，从设备清单里补
  if (deviceId && !deviceName) {
    const parsed = parseBackendDevice(deviceId)
    if (parsed) {
      const found = listings[FAMILY_KEY[parsed.backend]][parsed.ordinal]
      if (found) deviceName = found
    }
  }

  let onGpu = null
  if (offloaded !== null) onGpu = offloaded > 0
  else if (repeating !== null) onGpu = repeating > 0 || outputLayer
  else if (outputLayer) onGpu = true

  // 关键行（using / 卸载层数）优先，其次设备清单；最终按日志原顺序输出 ≤6 行
  const picked = evidence
    .slice()
    .sort((a, b) => a.weight - b.weight || a.order - b.order)
    .slice(0, 6)
    .sort((a, b) => a.order - b.order)

  return {
    backend,
    deviceId,
    deviceName,
    onGpu,
    offloaded: offloaded === null ? null : offloaded,
    total: total === null ? null : total,
    evidence: picked.map((e) => e.line),
  }
}

/* ------------------------------------------------- 绑定 vs 实际证据对比 */

function evidenceView(evidence) {
  const neutral = { backend: '', deviceId: '', deviceName: '', onGpu: null, ordinal: null, known: false }
  if (!isPlainObject(evidence)) return neutral
  const rawId = typeof evidence.deviceId === 'string' ? evidence.deviceId.trim() : ''
  const parsed = parseBackendDevice(rawId)
  const backend = typeof evidence.backend === 'string' && evidence.backend ? evidence.backend : (parsed ? parsed.backend : '')
  const deviceId = parsed ? parsed.id : rawId
  const deviceName = typeof evidence.deviceName === 'string' ? evidence.deviceName.trim() : ''
  const onGpu = evidence.onGpu === true ? true : evidence.onGpu === false ? false : null
  return {
    backend,
    deviceId,
    deviceName,
    onGpu,
    ordinal: parsed ? parsed.ordinal : null,
    known: !!(backend || deviceId || onGpu !== null),
  }
}

function bindingView(binding) {
  const empty = { present: false, auto: false, backend: '', id: '', ordinal: null, name: '' }
  if (binding == null) return empty
  let backend = ''
  let rawId = ''
  let name = ''
  if (typeof binding === 'string') {
    rawId = binding.trim()
  } else if (typeof binding === 'number') {
    rawId = deviceIdText(binding)
  } else if (isPlainObject(binding)) {
    backend = typeof binding.backend === 'string' ? binding.backend : ''
    rawId = deviceIdText(binding.deviceId != null ? binding.deviceId : (binding.device != null ? binding.device : binding.id))
    if (typeof binding.deviceName === 'string') name = binding.deviceName
    else if (typeof binding.name === 'string') name = binding.name
  } else {
    return empty
  }

  if (!rawId || isAutoId(rawId)) {
    return { present: true, auto: true, backend: backendOf(backend), id: '', ordinal: null, name }
  }
  /**
   * 1.9.108：多设备绑定（双卡均衡）——逐段解析，任何一段认不出来就标 unparsed，
   * 让 compareBinding 给「无法确认」而不是硬判一致/不一致。
   */
  const multiIds = splitBindingIds(rawId)
  if (multiIds.length > 1) {
    const parsedList = []
    const hintBackend = backendOf(backend)
    for (const id of multiIds) {
      const p = hintBackend ? parseBoundDevice(hintBackend, id) : parseBackendDevice(id)
      if (!p) {
        return { present: true, auto: false, backend: hintBackend, id: rawId.slice(0, 80), ordinal: null, name, unparsed: true }
      }
      if (!hintBackend && parsedList.length && p.backend !== parsedList[0].backend) {
        return { present: true, auto: false, backend: '', id: rawId.slice(0, 80), ordinal: null, name, unparsed: true }
      }
      parsedList.push(p)
    }
    return {
      present: true, auto: false,
      backend: hintBackend || parsedList[0].backend,
      id: parsedList.map((p) => p.id).join(','),
      ids: parsedList.map((p) => p.id),
      ordinals: parsedList.map((p) => p.ordinal),
      ordinal: null, name, multi: true,
    }
  }
  const parsed = parseBackendDevice(rawId)
  if (parsed) {
    return { present: true, auto: false, backend: backendOf(backend) || parsed.backend, id: parsed.id, ordinal: parsed.ordinal, name }
  }
  const b = backendOf(backend)
  if (b && /^\d{1,9}$/.test(rawId)) {
    const ordinal = Number(rawId)
    if (Number.isSafeInteger(ordinal)) {
      return { present: true, auto: false, backend: b, id: `${BACKEND_ENV[b].prefix}${ordinal}`, ordinal, name }
    }
  }
  // 认不出来但非空：标记 unparsed，让对比给出「无法确认」而不是硬判一致/不一致
  return { present: true, auto: false, backend: b, id: rawId.slice(0, 80), ordinal: null, name, unparsed: true }
}

function deviceLabel(id, name) {
  const nm = typeof name === 'string' ? name.trim() : ''
  return nm ? `${id} · ${nm}` : id
}

/**
 * 绑定 vs 实际证据对比。`ok:null` 表示证据不足（不冤枉）；
 * 显式绑定与证据冲突、或日志明确显示没卸载到 GPU 时给 `ok:false`。
 */
export function compareBinding(binding, evidence) {
  const want = bindingView(binding)
  const actual = evidenceView(evidence)
  // 第七轮 R7-CTL-03：ROCm 后端在 llama.cpp 日志里使用 HIP0/HIP1 这种设备名，
  // 面板/配置合法绑定值是 ROCm0；比较前把 HIP<n> 归一成 ROCm<n>，避免正确绑卡被误判不一致。
  const canonDevId = (id) => String(id || '').toLowerCase().replace(/^hip(?=\d+$)/, 'rocm')

  if (!want.present) return { ok: null, reason: '没有绑定配置，无法核验实际使用的显卡' }
  if (!actual.known) return { ok: null, reason: '日志里没有找到可用的设备证据（例如 using device 行），无法核验实际使用的显卡' }

  const actualText = actual.deviceId
    ? deviceLabel(actual.deviceId, actual.deviceName)
    : (actual.backend ? `${actual.backend}（日志未写具体设备）` : '未知设备')

  // 自动绑定：没有「应该在哪张卡」的承诺，只报告实际落卡
  if (want.auto) {
    if (actual.deviceId) {
      if (actual.onGpu === false) {
        return { ok: false, reason: `自动选择：日志显示实际使用 ${actualText}，但模型没有卸载到 GPU，可能回退到了 CPU` }
      }
      return { ok: true, reason: `自动选择：实际使用 ${actualText}，由驱动决定，符合预期` }
    }
    if (actual.onGpu === false) return { ok: false, reason: '自动选择：日志显示模型没有卸载到 GPU，可能回退到了 CPU' }
    return { ok: null, reason: '自动选择：日志有后端线索但没写具体设备，无法核验实际落卡' }
  }

  /**
   * 1.9.108：多设备绑定（双卡均衡）。
   *
   * 日志里的「实际设备」通常只写一个（`using device Vulkan0`），所以核验口径是
   * 「落在绑定列表里就算对」，而不是要求日志把两张卡都写出来。
   */
  if (want.multi) {
    const wantText = want.ids.join(' + ')
    if (actual.backend && want.backend && actual.backend !== want.backend) {
      return { ok: false, reason: `绑定的后端是 ${want.backend}，但日志显示实际使用 ${actualText}（${actual.backend}），与绑定不一致` }
    }
    if (!actual.deviceId) {
      if (actual.onGpu === false) {
        return { ok: false, reason: `绑定 ${wantText}，但日志显示模型没有卸载到 GPU，可能回退到了 CPU` }
      }
      return { ok: null, reason: `绑定 ${wantText}，但日志里没有实际使用设备的证据，无法确认落卡` }
    }
    const hit = want.ids.some((id) => canonDevId(id) === canonDevId(actual.deviceId))
    if (!hit) {
      return { ok: false, reason: `绑定 ${wantText}，但日志显示实际使用 ${actualText}，不在绑定列表里` }
    }
    if (actual.onGpu === false) {
      return { ok: false, reason: `绑定 ${wantText}，日志显示实际使用 ${actualText}，但模型没有卸载到 GPU（可能回退到 CPU）` }
    }
    return { ok: true, reason: `实际使用 ${actualText}，属于绑定 ${wantText}（双卡均衡）` }
  }

  const wantText = deviceLabel(want.id || '未知设备', want.name)
  if (want.unparsed) {
    return { ok: null, reason: `绑定值「${want.id}」无法识别为 CUDA/Vulkan/ROCm 设备，无法核验实际落卡` }
  }

  // 显式绑定：后端 / 设备序号 / 实际落卡三方对齐
  if (actual.backend && want.backend && actual.backend !== want.backend) {
    return { ok: false, reason: `绑定的后端是 ${want.backend}，但日志显示实际使用 ${actualText}（${actual.backend}），与绑定不一致` }
  }
  if (!actual.deviceId) {
    if (actual.onGpu === false) {
      return { ok: false, reason: `绑定 ${wantText}，但日志显示模型没有卸载到 GPU，可能回退到了 CPU` }
    }
    return { ok: null, reason: `绑定 ${wantText}，但日志里没有实际使用设备的证据，无法确认落卡` }
  }

  let mismatch = false
  if (want.id && actual.deviceId) {
    if (canonDevId(want.id) !== canonDevId(actual.deviceId)) {
      // 前缀不同但序号相同，且至少一侧不知道后端时，按序号认（不冤枉）
      const sameOrdinal = want.ordinal !== null && actual.ordinal !== null && want.ordinal === actual.ordinal
      mismatch = !(sameOrdinal && (!want.backend || !actual.backend))
    }
  }
  if (mismatch) {
    return { ok: false, reason: `绑定 ${wantText}，但日志显示实际使用 ${actualText}，与绑定不一致` }
  }
  if (actual.onGpu === false) {
    return { ok: false, reason: `绑定 ${wantText}，日志显示实际使用 ${actualText}，但模型没有卸载到 GPU（可能回退到 CPU）` }
  }
  return { ok: true, reason: `实际使用 ${actualText}，与绑定 ${wantText} 一致` }
}

/* ------------------------------------------------- 逐后端缺卡说明（1.9.2） */

/**
 * 给「逐后端设备清单」补上 `missing`：该后端装了、但没枚举到的物理卡。
 *
 * 为什么需要（1.9.2 实测 测试机）：AMD RX 9070 XT + NVIDIA Tesla T10 双卡，
 * CUDA 后端报出 `CUDA0 Tesla T10`，Vulkan 后端只报 `Vulkan0 AMD Radeon RX 9070 XT`。
 * 用户看到 Vulkan 下少一张卡，会以为插件没认出自己的卡；实际原因是那块 Tesla 装的
 * 驱动不带 Vulkan 支持（系统 `vulkaninfo` 也只列出 AMD 一张卡），软件层无从枚举。
 * 面板据此如实说明，而不是让人猜。
 *
 * 判定保守（宁可少提示，不可错提示）：
 *   1) 已在本后端设备里出现过（结构化归属）→ 不算 missing；
 *   2) 本后端已报出同厂商的卡 → 不算 missing。原因：驱动型号名可能与 WMI 不同
 *      （实测 WMI 报 `NVIDIA Tesla T4`、CUDA 报 `Tesla T10`，同卡装 T4 兼容驱动），
 *      只按名字比会把「已枚举到」误报成「没枚举到」。
 *
 * @param {Array} gpus 物理卡清单（detect 结果，含 virtual/vendor/name）
 * @param {Array} inventory 逐后端清单（就地补上 missing 字段）
 * @returns {Array} 同一个 inventory
 */
export function fillMissingDevices(gpus, inventory, opts = {}) {
  const list = Array.isArray(gpus) ? gpus : []
  // 1.9.3：NVIDIA 驱动模式（TCC/WDDM）与型号不一致（T4 驱动装 T10 卡）的证据，
  // 用来把「Vulkan 看不到这张卡」的笼统提示换成能照着做的具体建议。
  const nvModels = Array.isArray(opts.nvidiaDriverModels) ? opts.nvidiaDriverModels : []
  const nvMismatch = Array.isArray(opts.nvidiaModelMismatch) ? opts.nvidiaModelMismatch : []
  const mapped = list.map((g) => {
    const name = typeof (g && g.name) === 'string' ? g.name : ''
    const vendor = (g && typeof g.vendor === 'string' && g.vendor) || vendorFromNameOnly(name)
    return {
      name,
      vendor,
      virtual: !!(g && g.virtual),
      // 1.9.13：带上 PCI 位置与设备号，用于和 nvidia-smi 精确配对。
      // 之前靠型号名互相猜，而型号名恰恰是 T10/T4 这类兼容性安装里冲突的那一项。
      busId: String((g && g.busId) || ''),
      pciDevice: String((g && g.pciDevice) || ''),
    }
  })
  const entries = Array.isArray(inventory) ? inventory : []
  for (const b of entries) {
    if (!b || typeof b !== 'object') continue
    if (/未安装/.test(String(b.error || ''))) { b.missing = []; continue }
    const ownDevices = Array.isArray(b.devices) ? b.devices : []
    const label = typeof b.label === 'string' && b.label ? b.label : String(b.backend || '该后端')
    // 只有 Vulkan 这类「走显示适配器栈」的后端才适用 TCC 解释；CUDA 在 TCC 下照常可用。
    const graphicsBackend = /vulkan/i.test(String(b.backend || ''))
    const missing = []
    for (const g of mapped) {
      if (g.virtual || !g.vendor) continue
      const gnorm = normalizeName(g.name)
      // 1) 已在本后端设备里出现过：同厂商 + 型号词有重合，或整名能匹配
      const owned = ownDevices.some((raw) => {
        const parsed = parseBackendDevice(String(raw || ''))
        const nm = parsed ? parsed.name : String(raw || '')
        const norm = normalizeName(nm)
        if (!norm) return false
        if (vendorFromNameOnly(nm) !== g.vendor) return false
        if (gnorm && (norm.includes(gnorm) || gnorm.includes(norm))) return true
        const words = gnorm.split(' ').filter((w) => w.length >= 3)
        return words.length > 0 && words.some((w) => norm.includes(w))
      })
      if (owned) continue
      // 2) 本后端已报出同厂商的卡（型号名对不上也算）
      if (ownDevices.some((raw) => {
        const parsed = parseBackendDevice(String(raw || ''))
        return vendorFromNameOnly(parsed ? parsed.name : String(raw || '')) === g.vendor
      })) continue

      // ---- 1.9.3：给 NVIDIA 卡算出「为什么 + 怎么修」，其余情况保持通用说明 ----
      let reason = `系统层这个后端看不到 ${VENDOR_LABELS[g.vendor] || g.vendor} 设备（多为驱动未提供此后端支持），不是插件漏列`
      let driverModel = ''
      let modelMismatch = null
      if (graphicsBackend && g.vendor === 'nvidia') {
        // 1.9.13：**按 PCI 位置精确配对**，不再按型号名猜。
        //
        // 旧逻辑要求两边型号名有词重合，但真实场景（T10 装 T4 驱动）里
        //   Windows 报 `NVIDIA Tesla T4`，nvidia-smi 报 `Tesla T10`
        // 两边唯一共同的词是 `tesla`，靠它猜会配错卡；多卡时更不可靠。
        // 现在用 busId（`7:0.0`）配对——同一张物理卡的总线位置一定相同。
        const nvidiaCount = mapped.filter((x) => x.vendor === 'nvidia' && !x.virtual).length
        const pickByBus = (arr) => {
          const bus = String(g.busId || '')
          if (bus) return arr.find((m) => String((m && m.busId) || '') === bus) || null
          // 没有 busId 时才退回唯一性兜底；仍不按型号名硬配
          return (nvidiaCount === 1 && arr.length === 1) ? arr[0] : null
        }
        const hitModel = pickByBus(nvModels)
        driverModel = (hitModel && hitModel.driverModel) || ''
        const hitMismatch = pickByBus(nvMismatch)
        // 新的三方核对结果（detectNvidiaModelMismatch）形状变了：
        // {windowsName, smiName, pciDevice, authoritative, source, mismatch}
        // 这里适配成界面要用的 {reported, detected, authoritative, pciDevice}
        modelMismatch = hitMismatch
          ? {
            reported: hitMismatch.windowsName,          // 驱动自称的型号
            detected: hitMismatch.smiName,              // nvidia-smi 报的型号
            authoritative: hitMismatch.authoritative,   // 结论（PCI 号优先，查不到回退 nvidia-smi）
            pciDevice: hitMismatch.pciDevice,
            source: hitMismatch.source,
          }
          : null
        if (driverModel === 'TCC') {
          // Tesla 计算卡默认状态：TCC 只走计算，不进显示适配器栈，Vulkan/D3D 枚举不到。
          const extra = modelMismatch
            ? `另外这块卡是「用 ${modelMismatch.reported} 的驱动装 ${modelMismatch.authoritative}」的兼容性安装，切到 WDDM 后还可能因为型号对不上而进不了任务管理器，需要改注册表让 Windows 正确识别。`
            : ''
          reason = `这张卡当前处于 TCC 模式（Tesla 计算卡默认如此），TCC 下不出现在显示适配器栈里，所以 Vulkan 枚举不到它；走 CUDA 不受影响。${extra}要用 Vulkan 需要切到 WDDM 模式（nvidia-smi -g 0 -dm 1，改完要重启）。这不是插件漏列。`
        } else if (modelMismatch) {
          // 已是 WDDM 仍枚举不到 → 典型的「驱动型号 ≠ 实际型号」识别问题。
          const pciNote = modelMismatch.pciDevice
            ? `（PCI 设备号 ${modelMismatch.pciDevice}${modelMismatch.source === 'pci' ? ' 指向 ' + modelMismatch.authoritative : ''}）`
            : ''
          reason = `驱动报的是 ${modelMismatch.reported}，但卡实际是 ${modelMismatch.authoritative}${pciNote}，属于兼容性安装。这样 Windows 可能不把它当作显示设备（任务管理器里也看不到它），Vulkan 因此枚举不到。需要改注册表让 Windows 识别到 ${modelMismatch.authoritative}。这不是插件漏列。`
        }
      }

      missing.push({
        name: g.name,
        vendor: g.vendor,
        driverModel,
        modelMismatch,
        reason,
      })
    }
    b.missing = missing
  }
  return inventory
}

/**
 * 硬件探测：这台机器上有什么 NPU、什么显卡、谁的。
 *
 * 只用 Windows 自带的能力（CIM / PnP），不加依赖：
 *   - Win32_VideoController 拿显卡（注意 AdapterRAM 是 uint32，核显会显示 512MB，不可信）
 *   - Win32_PnPEntity / Get-PnpDevice 拿 NPU（Win11 把它归到 ComputeAccelerator 类）
 *
 * 目标是给后端选型提供依据，不追求完备：认不出厂商就当没有，交给回退链。
 */
import { execFile } from 'node:child_process'
import fsSync from 'node:fs'
import pathMod0 from 'node:path'

/** PCI 厂商号 → 归一化厂商名 */
const VENDOR_BY_PCI = {
  '10de': 'nvidia',
  '1002': 'amd',
  '1022': 'amd',   // AMD 的 NPU / 芯片组也走这个
  '8086': 'intel',
  '5143': 'qualcomm',
}

/** 虚拟显示器、远控、模拟器一律不算显卡 */
const VIRTUAL_RE = /virtual|basic display|remote|parsec|sunshine|spacedesk|mumu|displaylink|idd|mirror/i

export function vendorFromPnp(pnp) {
  const m = /VEN_([0-9A-F]{4})/i.exec(String(pnp || ''))
  return m ? (VENDOR_BY_PCI[m[1].toLowerCase()] || '') : ''
}

export function vendorFromName(name) {
  const n = String(name || '').toLowerCase()
  if (/nvidia|geforce|rtx|quadro|tesla/.test(n)) return 'nvidia'
  if (/\bamd\b|radeon|firepro|instinct/.test(n)) return 'amd'
  if (/intel|\barc\b|iris|uhd graphics|hd graphics/.test(n)) return 'intel'
  if (/qualcomm|adreno|snapdragon/.test(n)) return 'qualcomm'
  return ''
}

/** 名字和 PNP 号两个来源交叉判断，PNP 优先（改名骗不过它） */
export function detectVendor(name, pnp) {
  return vendorFromPnp(pnp) || vendorFromName(name)
}

export function isVirtualDisplay(name, pnp) {
  const p = String(pnp || '')
  if (/^ROOT\\/i.test(p)) return true          // MuMu 这类根设备
  if (/^SWD\\/i.test(p)) return true           // 软件显示适配器
  return VIRTUAL_RE.test(String(name || ''))
}

function psJson(script, timeoutMs = 15000) {
  const wrapped = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + script
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', wrapped],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return resolve(null)
        try { resolve(JSON.parse(String(stdout || '').trim() || 'null')) } catch { resolve(null) }
      })
  })
}

/** 把 CIM 的单对象/数组统一成数组 */
function asArray(v) {
  if (!v) return []
  return Array.isArray(v) ? v : [v]
}

/* ------------------------------------------- 核显/APU 的共享显存 */

/**
 * 判断一块卡是不是「核显 / APU」（显存主要来自共享系统内存）。
 *
 * 为什么必须单独处理（1.9.14 修的真实问题）：
 * Windows 对 APU 核显只报**专用**显存，本机实测 AMD Radeon 8060S：
 *   Win32_VideoController.AdapterRAM = 536870912  (512 MB)
 *   注册表 HardwareInformation.qwMemorySize = 536870912  (512 MB)
 * 两个来源都是 512 MB —— 所以**不是 uint32 截断**（老注释里的猜测是错的），
 * 而是 APU 的真实结构：专用显存只要 512 MB，大头是共享系统内存。
 * dxdiag 同时给出三个数才看得清：
 *   Display Memory:  16282 MB   ← 实际可用总量
 *   Dedicated Memory:  334 MB
 *   Shared Memory:   15947 MB   ← 共享系统内存
 *
 * 旧行为：把 512 MB 当显存 → `vramCapacityGB(512)` → 界面写「显存 1 GB」，
 * 而这张卡实际能用 16 GB。用户看到的就是「显存严重偏小」。
 *
 * 判据（任一命中即视为核显）：型号名含 APU / 核显常见写法；
 * 或 PCI 厂商是 AMD 且型号是集显系列（Radeon 6xxM/7xxM/8xxM、Vega、Radeon Graphics 等）。
 * 认不出就当独显处理（保守：宁可少标，不可把独显说成共享）。
 */
export function isIntegratedGpu(name, vendor, pnp) {
  const s = String(name || '').toLowerCase()
  if (!s) return false
  // Intel 的全部消费级核显写法
  if (/intel/.test(s) && (/iris|uhd|hd graphics|arc graphics/.test(s))) return true
  // AMD APU / 集显
  if (/(radeon).*(graphics)/.test(s) && !/\brx\b|\bpro\b.*w[0-9]/.test(s)) return true
  if (/\bvega\b/.test(s) && !/radeon vii/.test(s)) return true
  if (/radeon\s+(?:[6-9]\d{2}m|[6-9]\d{2}s)\b/.test(s)) return true
  if (/\bapu\b/.test(s)) return true
  // Qualcomm / ARM 平台核显
  if (/adreno/.test(s)) return true
  // PNPDeviceID 里带 SUBSYS 且是 AMD 的集显（VEN_1002 + 已知集显 DeviceID 不好穷举，
  // 交给上面的名字判据；这里只兜底 8060S 这类明确见过的新 APU）
  if (/8060s|890m|880m|780m|760m|740m|680m|660m/.test(s)) return true
  return false
}

/**
 * 从 dxdiag 报告里解析每块显示适配器的显存三件套。
 *
 * 为什么用 dxdiag：它是 Windows 自带、无需额外依赖、且**唯一**能直接给出
 * 「Display Memory（总量）/ Dedicated / Shared」的口径。CIM 和注册表都只有专用那部分。
 *
 * 解析失败一律返回空数组——探测失败不能让硬件探测主流程挂掉。
 *
 * @returns {Promise<Array<{name: string, displayMB: number, dedicatedMB: number, sharedMB: number}>>}
 */
export async function detectDxdiagVram(opts = {}) {
  const exec = opts.execFile || execFile
  const fsMod = opts.fs || (await import('node:fs'))
  const osMod = opts.os || (await import('node:os'))
  const pathMod = opts.path || (await import('node:path'))
  // 1.9.81：临时文件也优先落在数据根（cacheDir/.cache/tmp），不写死系统 temp
  const tmpRoot = String(opts.tmpDir || '').trim()
  if (tmpRoot) { try { fsMod.mkdirSync(tmpRoot, { recursive: true }) } catch { /* 建不出来退回系统 temp */ } }
  const outFile = pathMod.join(tmpRoot || osMod.tmpdir(), `dnp-dxdiag-${process.pid}-${Date.now()}.txt`)
  try {
    await new Promise((resolve) => {
      // dxdiag /t 需要时间（实测数秒）；超时也必须继续，拿不到就是拿不到
      exec('dxdiag', ['/t', outFile], { windowsHide: true, timeout: 20000 }, () => resolve())
    })
    let text = ''
    try {
      const raw = fsMod.readFileSync(outFile)
      if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
        text = raw.toString('utf16le', 2)
      } else if (raw.length >= 4 && raw[1] === 0x00 && raw[3] === 0x00) {
        text = raw.toString('utf16le')
      } else {
        text = raw.toString('utf8')
        if (text.includes('\uFFFD')) {
          try { text = new TextDecoder('gb18030').decode(raw) } catch { /* keep utf8 */ }
        }
      }
    } catch { return [] }
    return parseDxdiagText(text)
  } catch {
    return []
  } finally {
    try { fsMod.rmSync(outFile, { force: true }) } catch { /* 清理失败不影响结果 */ }
  }
}

/**
 * dxdiag 里的卡名与 CIM 的卡名是否指同一块卡。
 * 两处通常一致，但 dxdiag 可能少写 (TM) / 多写厂商前缀，所以做宽松比对。
 */
export function namesLikelySame(a, b) {
  const norm = (s) => String(s || '')
    .toLowerCase()
    .replace(/\(tm\)|\(r\)|[®™]/g, '')
    .replace(/\b(amd|nvidia|intel)\b/g, '')
    .replace(/[^a-z0-9]+/g, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  return x === y || x.includes(y) || y.includes(x)
}

/**
 * dxdiag 显存结果的缓存。
 *
 * 1.9.14 修的两个真实事故：
 *   a) 性能：dxdiag 一次实测 **19 秒**。把它内联进 `detectHardware()` 后，
 *      装配级测试立刻抓到「缓存命中后 state 仍要 18.6 秒」（要求 <300ms）。
 *   b) 冷启动：就算加进程内缓存，第一次仍然要等 19 秒才返回硬件信息。
 *
 * 解法是**两级缓存 + 后台预取**，让 `detectHardware()` 永远不跑 dxdiag：
 *   1. 内存缓存（最快，命中 0 开销）
 *   2. 磁盘缓存（跨进程/重启有效，`<cacheDir>/dxdiag-vram.json`）
 *   3. 都没有 → 返回空数组，`detectHardware` 用「专用显存」并标记（如实但不准）
 * 随后由 `warmDxdiagVram()` 在**后台**跑一次 dxdiag 并落盘，下次探测就准了。
 *
 * 显存容量是静态硬件属性（只有改 BIOS 显存分配才会变），所以缓存没有过期问题；
 * 面板「重新探测」会显式作废。
 */
let _dxVramCache = null
let _dxVramAt = 0
const DX_VRAM_TTL_MS = 30 * 60 * 1000
/** 正在后台预取时避免重复起 dxdiag（一次 19 秒，不能并发跑多个） */
let _dxVramWarming = null

/** 作废 dxdiag 显存缓存（内存 + 磁盘），面板「重新探测」时调用 */
export function invalidateDxdiagVram(cacheDir) {
  _dxVramCache = null
  _dxVramAt = 0
  try {
    const f = dxVramCacheFile(cacheDir)
    if (f) fsSync.rmSync(f, { force: true })
  } catch { /* 删缓存失败不影响功能 */ }
}

/** 磁盘缓存文件路径（跟随 dataRoot 的 .cache 目录；拿不到就返回空串=只用内存缓存） */
function dxVramCacheFile(cacheDir) {
  try {
    if (!cacheDir) return ''
    return pathMod0.join(String(cacheDir), '.cache', 'dxdiag-vram.json')
  } catch { return '' }
}

/** 读磁盘缓存（失败一律返回 null） */
function readDxVramDisk(cacheDir) {
  const f = dxVramCacheFile(cacheDir)
  if (!f) return null
  try {
    const j = JSON.parse(fsSync.readFileSync(f, 'utf8'))
    return Array.isArray(j && j.list) ? j.list : null
  } catch { return null }
}

/** 写磁盘缓存（失败不影响功能） */
function writeDxVramDisk(cacheDir, list) {
  const f = dxVramCacheFile(cacheDir)
  if (!f) return
  try {
    fsSync.mkdirSync(pathMod0.dirname(f), { recursive: true })
    fsSync.writeFileSync(f, JSON.stringify({ at: Date.now(), list }), 'utf8')
  } catch { /* 写缓存失败不影响功能 */ }
}

/**
 * **只读**的 dxdiag 显存缓存（绝不触发 dxdiag）。
 *
 * 这是 `detectHardware()` 唯一该用的入口：内存 → 磁盘 → 空。
 * 慢了就有问题，所以这里**任何情况下都不会去跑 dxdiag**。
 *
 * @param {string} cacheDir  数据根的 .cache 目录所在（通常是 dataRoot）
 * @returns {Array} 显存清单；没缓存时为空数组
 */
export function readDxdiagVramCache(cacheDir) {
  const now = Date.now()
  if (_dxVramCache !== null && now - _dxVramAt < DX_VRAM_TTL_MS) return _dxVramCache
  const disk = readDxVramDisk(cacheDir)
  if (disk) {
    _dxVramCache = disk
    _dxVramAt = now
    return disk
  }
  return []
}

/**
 * **后台**预取 dxdiag 显存并写缓存。fire-and-forget，绝不阻塞调用方。
 *
 * 什么时候调：插件启动后、以及「重新探测」之后。这样用户下次打开面板
 * （或几秒后轮询）就拿到准确的核显显存，而首屏不会被 dxdiag 拖住 19 秒。
 *
 * @param {object} opts { cacheDir, execFile }
 * @returns {Promise<void>} 立刻返回，不等待 dxdiag
 */
export function warmDxdiagVram(opts = {}) {
  // 并发调用复用同一在飞 Promise（调用方 await 时能等到预热完成，而不是立刻返回旧空缓存）
  if (_dxVramWarming) return _dxVramWarming
  _dxVramWarming = Promise.resolve()
    .then(() => detectDxdiagVram({
      execFile: opts.execFile,
      // 数据根的 .cache/tmp 优先（不往系统 temp 写插件数据）
      tmpDir: opts.cacheDir ? pathMod0.join(String(opts.cacheDir), '.cache', 'tmp') : '',
    }))
    .then((list) => {
      const arr = Array.isArray(list) ? list : []
      _dxVramCache = arr
      _dxVramAt = Date.now()
      writeDxVramDisk(opts.cacheDir, arr)
      return arr
    })
    .catch(() => [])
    .finally(() => { _dxVramWarming = null })
  return _dxVramWarming
}

/** 从 dxdiag 纯文本里抽显卡段落的显存数据（独立出来便于测试） */
export function parseDxdiagText(text) {  const s = String(text || '')
  if (!s) return []
  // 按 Card name 切段；dxdiag 里每个显示设备一段
  const blocks = s.split(/(?:Card name|名称)\s*:\s*/i).slice(1)
  const out = []
  for (const block of blocks) {
    const nameMatch = block.match(/^([^\r\n]+)/)
    const name = nameMatch ? nameMatch[1].trim() : ''
    const grab = (re) => {
      const m = block.match(re)
      return m ? Number(String(m[1]).replace(/[^\d]/g, '')) : 0
    }
    const displayMB = grab(/(?:Display Memory|显示内存)\s*:\s*([\d.,]+)\s*MB/i)
    const dedicatedMB = grab(/(?:Dedicated Memory|专用内存)\s*:\s*([\d.,]+)\s*MB/i)
    const sharedMB = grab(/(?:Shared Memory|共享内存)\s*:\s*([\d.,]+)\s*MB/i)
    if (!name) continue
    if (!displayMB && !dedicatedMB && !sharedMB) continue
    out.push({ name, displayMB, dedicatedMB, sharedMB })
  }
  return out
}

/**
 * GPU 显存的标准档位（MiB）。显卡容量只有这些规格，不存在「15G」这种值。
 */
const VRAM_STEPS_MB = Object.freeze([
  1024, 2048, 3072, 4096, 6144, 8192, 10240, 11264, 12288,
  16384, 20480, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072,
])

/**
 * 把观测到的显存归一到标准容量档位（GB）。
 *
 * 为什么不能直接 `Math.round(mb / 1024)`（1.9.4 修的真实事故）：
 * 系统读到的显存**不是标称容量**，会被这三样吃掉一部分：
 *   1. ECC 校验区 —— Tesla 卡开 ECC 后固定占 1/16（16GB 卡报 15360 MiB）；
 *   2. 驱动/固件保留区；
 *   3. 其它进程占用。
 * 实测用户机器（Tesla T10，标称 16GB，ECC 已关但未重启）：`--list-devices`
 * 报 15359 MiB，`Math.round(15359 / 1024)` = 15，界面就写成「15G」——
 * 但**根本不存在 15G 的卡**，用户当场指出并要求不能再出现。
 *
 * 做法：取误差最小的标准档位，误差 ≤15% 才认同（ECC 6.25% + 保留区都在内）；
 * 误差过大说明是真非标准容量，此时按观测值报，不硬套档位。
 *
 * @param {number} mb 观测到的显存（MiB）
 * @returns {number} 归一后的容量（GB）；无法判断返回 0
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
 * 探测本机硬件。
 * @returns {Promise<{gpus: Array, npus: Array, available: boolean}>}
 */
export async function detectHardware(opts = {}) {
  const ps = opts.psJson || psJson

  // 一次 PowerShell 里把两边都问完，少起一个进程
  const script = `
    $gpus = Get-CimInstance Win32_VideoController |
      Select-Object Name, PNPDeviceID, DriverVersion, AdapterRAM
    # 1.9.13：每张显示适配器的 PnP 位置（总线/设备/功能）。
    # 这是把 Windows 侧和 nvidia-smi 侧钉到**同一张物理卡**上的唯一可靠依据——
    # 型号名在「T10 装 T4 驱动」这类兼容性安装下必然对不上，不能用来配对。
    # 1.9.79 修（真机复现，本机双显卡）：原来对每张卡分别调 2 次
    # Get-PnpDeviceProperty（LocationInfo + BusNumber），4 次调用实测 11.2 秒；
    # 加上 CIM / PnP 枚举整段脚本 15.5 秒 —— 超过 psJson 的 15 秒上限，
    # detectHardware() 直接拿到 null：面板显示「探测失败」、后端链退化成
    # 只有 Vulkan 兜底（CUDA / ROCm 都不再推荐）。
    #
    # 两处根因，一起修：
    #   1) BusNumber 从来没人用（parseWindowsLocation 只解析 LocationInfo），
    #      别为它多跑一次属性查询；
    #   2) LocationInfo 在注册表里就有（同一个 DEVPKEY，0.03 秒读完所有卡），
    #      不需要逐卡走 PnP API。注册表值是 INF 资源引用形态
    #        @System32\drivers\pci.sys,#65536;PCI bus %1, device %2, function %3;(7,0,0)
    #      末尾三元组交给 JS 端 parseWindowsLocation 解析。
    $loc = @{}
    foreach ($g in $gpus) {
      $id = [string]$g.PNPDeviceID
      if (-not $id) { continue }
      $raw = ''
      try {
        $raw = [string](Get-ItemProperty -Path ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\' + $id) -ErrorAction SilentlyContinue).LocationInformation
      } catch { }
      if ($raw) { $loc[$id] = [pscustomobject]@{ location = $raw; bus = '' } }
    }
    $npus = @()
    # Win11 把 NPU 归到 ComputeAccelerator 类；Win10 没有这个类，只能按名字兜底。
    #
    # 1.9.79 修（真机复现）：兜底正则的 'NPU' 没有词边界，而 -match 大小写不敏感，
    # 于是命中了 "USB Input Device" 里的 "npu"（I-npu-t）。本机没有 NPU，
    # 却探出 12 个「USB Input Device」塞进 NPU 列表：面板 NPU 一栏全是噪音，
    # probe.mjs 的 hasNpu 也跟着变成 true（「本机未检测到 NPU」那条被吞掉）。
    # 加词边界并排除输入设备类名称后才算数。
    try {
      $npus = Get-CimInstance Win32_PnPEntity -Filter "PNPClass='ComputeAccelerator'" -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -eq 'OK' } |
        Select-Object Name, PNPDeviceID, Status
    } catch { }
    if (-not $npus) {
      try {
        $npus = Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue |
          Where-Object {
            $n = [string]$_.Name
            ($n -match '(?i)\\b(NPU|IPU)\\b|Neural|AI Boost|Compute Accelerator|XDNA|神经处理') -and
            ($n -notmatch '(?i)\\b(Input|Keyboard|Mouse|HID|Camera|Audio|USB)\\b')
          } |
          Select-Object Name, PNPDeviceID, Status
      } catch { }
    }
    # 1.8.0：Win32_VideoController.AdapterRAM 是 uint32，>4GB 会被截断（核显常显示 512MB），
    # 多显卡挑卡时显存是关键依据 → 从显示适配器类注册表读 qwMemorySize（INT64，按 DriverDesc 对名）。
    $vram = @{}
    try {
      Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\*' -ErrorAction SilentlyContinue |
        Where-Object { $_.'HardwareInformation.qwMemorySize' -or $_.'HardwareInformation.MemorySize' } |
        ForEach-Object {
          $size = if ($_.'HardwareInformation.qwMemorySize') { [int64]$_.'HardwareInformation.qwMemorySize' } else { 0 }
          if ($size -gt 0 -and $_.DriverDesc) { $vram[[string]$_.DriverDesc] = $size }
        }
    } catch { }
    [pscustomobject]@{
      gpus = @($gpus)
      npus = @($npus)
      vram = $vram
      loc = $loc
    } | ConvertTo-Json -Depth 4 -Compress
  `

  const raw = await ps(script)
  const vramMap = (raw && raw.vram && typeof raw.vram === 'object') ? raw.vram : {}
  const locMap = (raw && raw.loc && typeof raw.loc === 'object') ? raw.loc : {}
  // 1.9.14：核显/APU 的显存在共享系统内存里，CIM 与注册表都只报专用那 512MB。
  // dxdiag 能给出「总量 = 专用 + 共享」，是唯一可靠口径。
  //
  // **关键：这里绝不跑 dxdiag**（一次实测 19 秒，会把首屏拖死）。
  // 只读缓存（内存→磁盘），拿不到就退回专用显存并如实标注；
  // 真正的 dxdiag 由 `warmDxdiagVram()` 在后台跑完落盘，下次探测就准了。
  const prelim = asArray(raw && raw.gpus).filter((g) => (g.Name || '') && !isVirtualDisplay(g.Name || '', g.PNPDeviceID || ''))
  const needsDxdiag = prelim.some((g) => isIntegratedGpu(g.Name || '', detectVendor(g.Name || '', g.PNPDeviceID || ''), g.PNPDeviceID || ''))
  let dxVram = []
  if (needsDxdiag) {
    if (typeof opts.dxdiagVram === 'function') {
      // 测试可注入
      try { dxVram = (await opts.dxdiagVram()) || [] } catch { dxVram = [] }
    } else {
      dxVram = readDxdiagVramCache(opts.cacheDir)
    }
  }
  const gpus = asArray(raw && raw.gpus)
    .map((g) => {
      const name = g.Name || ''
      const pnp = g.PNPDeviceID || ''
      const exact = Number(vramMap[name]) || 0
      const legacy = Number(g.AdapterRAM) > 0 ? Number(g.AdapterRAM) : 0
      // 注册表 INT64 优先；读不到才退回 AdapterRAM（uint32 会截断，>4GB 不可信）
      const observedMB = exact > 0 ? Math.round(exact / 1048576) : (legacy > 0 ? Math.round(legacy / 1048576) : 0)
      const vendor = detectVendor(name, pnp)
      const virtual = isVirtualDisplay(name, pnp)
      const integrated = !virtual && isIntegratedGpu(name, vendor, pnp)
      // ---- 1.9.14：核显用 dxdiag 的「总量」（专用 + 共享系统内存）----
      let vramMBFinal = observedMB
      let vramShared = false
      let vramNote = ''
      if (integrated) {
        const hit = dxVram.find((d) => d && namesLikelySame(d.name, name))
        if (hit && hit.displayMB > 0) {
          vramMBFinal = hit.displayMB
          vramShared = hit.sharedMB > 0
          vramNote = hit.sharedMB > 0
            ? `其中共享系统内存 ${Math.round(hit.sharedMB / 1024 * 10) / 10} GB`
            : ''
        } else if (observedMB > 0) {
          // dxdiag 拿不到 → 保留专用值，但**标明这是专用**，不要让它看起来像全部
          vramShared = true
          vramNote = '仅专用显存，核显实际可用约等于共享系统内存'
        }
      }
      // 1.9.13：PnP 位置（总线/设备/功能）→ 归一成 `bus:dev.fn`，与 nvidia-smi 的 bus_id 可直比
      const locEntry = locMap[pnp] || {}
      const bus = parseWindowsLocation(locEntry)
      return {
        name,
        vendor,
        pnp,
        driver: g.DriverVersion || '',
        virtual,
        // vramMB 是**观测值**（可能被 ECC/保留区吃掉，如 16G 卡报 15360）；
        // 核显则是「专用 + 共享」的总量（1.9.14）
        vramMB: vramMBFinal,
        // vramGB 是**归一后的标称容量**（15360 → 16），界面显示统一用它，
        // 避免把「15G」这种不存在的规格写到用户面前。
        vramGB: vramCapacityGB(vramMBFinal),
        // 1.9.14：显存是否含共享系统内存（核显/APU）。界面据此标注，避免误解为独占。
        integrated,
        vramShared,
        vramNote,
        // 1.9.13：PCI 设备号（`DEV_1E37` → `1E37`），型号的硬证据
        pciDevice: parsePnpDeviceId(pnp),
        // 1.9.13：`7:0.0` 形态的总线位置，用于和 nvidia-smi 精确配对；取不到就空串
        busId: bus,
      }
    })
    .filter((g) => g.name)

  const npus = asArray(raw && raw.npus)
    .map((n) => {
      const name = n.FriendlyName || n.Name || ''
      const pnp = n.InstanceId || n.PNPDeviceID || ''
      return {
        name,
        vendor: detectVendor(name, pnp),
        pnp,
        status: n.Status || '',
      }
    })
    .filter((n) => n.name)

  /**
   * 1.9.17：真正把 NVIDIA 型号裁决**接上线**。
   *
   * 前面两版（1.9.15/1.9.16）都写了 `mapInventory` 里按 busId 配对、输出 `displayName` 的逻辑，
   * 但一直没人给它喂数据：
   *   - `detectNvidiaModelMismatch()` 从来没被调用过；
   *   - `detectHardware()` 的返回值里从来没有 `nvidiaDriverModels` / `nvidiaModelMismatch` 字段；
   *   - `probe.mjs` 读 `hw.nvidiaDriverModels` 永远是 undefined。
   * 于是对端「驱动报 T4、PCI 数字 1E37 其实是 T10」这个已查实的结论**一次都没到过界面**，
   * 用户连报两轮「引擎与硬件依旧显示 T4」。根因就在这三处断链，不是没重启。
   *
   * 这里补上：有 NVIDIA 卡时才问 nvidia-smi（没有就不起进程，AMD/Intel 机器零额外开销）。
   */
  let nvidiaDriverModels = []
  let nvidiaModelMismatch = []
  let vulkanDevices = []
  const nvCards = gpus.filter((g) => g && !g.virtual && g.vendor === 'nvidia')
  const [smiResult, vkResult] = await Promise.all([
    nvCards.length
      ? Promise.resolve(opts.nvidiaDriverModels ? opts.nvidiaDriverModels() : detectNvidiaDriverModels({ execFile: opts.execFile })).catch(() => [])
      : Promise.resolve([]),
    Promise.resolve(opts.vulkanDevices ? opts.vulkanDevices() : detectVulkanDevices({ execFile: opts.execFile })).catch(() => []),
  ])
  vulkanDevices = Array.isArray(vkResult) ? vkResult : []
  try {
    if (nvCards.length) {
      nvidiaDriverModels = Array.isArray(smiResult) ? smiResult : []
      nvidiaModelMismatch = detectNvidiaModelMismatch(gpus, nvidiaDriverModels)
      for (const g of nvCards) {
        const hit = nvidiaDriverModels.find((m) => m && m.busId && g.busId && m.busId === g.busId)
          || (nvCards.length === 1 && nvidiaDriverModels.length === 1 ? nvidiaDriverModels[0] : null)
        if (hit && Number(hit.vramMB) > 0) {
          g.vramMB = Number(hit.vramMB)
          g.vramGB = vramCapacityGB(g.vramMB)
        }
        if (hit && hit.driverModel) {
          g.driverModel = String(hit.driverModel).toUpperCase()
        }
        const mm = nvidiaModelMismatch.find((x) => x && x.busId && g.busId && x.busId === g.busId)
        if (mm && mm.authoritative) {
          g.displayName = mm.authoritative
        }
      }
    }
  } catch { /* nvidia-smi 不可用/超时都不能拖垮硬件探测 */ }

  for (const g of gpus) {
    if (g && !g.virtual) {
      g.canonicalName = canonicalGpuLabel(g)
    }
  }

  return { gpus, npus, available: !!raw, nvidiaDriverModels, nvidiaModelMismatch, vulkanDevices }
}

/**
 * 通过系统 `vulkaninfo --summary` 探测 OS 层实际暴露给 Vulkan 的物理设备名列表。
 * 用于在尚未安装 `llamacpp-vulkan` 时，依然能准确判断某张卡（如 TCC 模式 Tesla T10）
 * 是否具备 Vulkan 枚举。失败或无 vulkaninfo 时静默返回空数组。
 */
export async function detectVulkanDevices(opts = {}) {
  const exec = opts.execFile || execFile
  const out = await new Promise((resolve) => {
    exec('vulkaninfo', ['--summary'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      resolve(err && !stdout ? '' : String(stdout || ''))
    })
  })
  if (!out) return []
  const names = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*deviceName\s*=\s*(.+?)\s*$/i.exec(line)
    if (m && m[1]) names.push(m[1].trim())
  }
  return names
}

const GPU_VENDOR_CANONICAL = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel', qualcomm: 'Qualcomm' }

/**
 * 全插件唯一的 GPU 规范命名函数（单一事实来源，与 ui-src/utils.js `gpuDisplayLabel` 完全同口径）：
 * 输出如 `AMD Radeon RX 9070 XT 16G` / `NVIDIA Tesla T10 16G`。
 */
export function canonicalGpuLabel(g) {
  if (!g || typeof g !== 'object') return ''
  const rawName = String(g.displayName || g.name || '').trim()
  if (!rawName) return ''
  const vendor = /^nvidia\b|tesla|quadro|geforce|\brtx\b|\bgtx\b/i.test(rawName)
    ? 'NVIDIA'
    : /^amd\b|radeon|instinct|firepro/i.test(rawName)
      ? 'AMD'
      : /^intel\b|^arc\b/i.test(rawName)
        ? 'Intel'
        : (GPU_VENDOR_CANONICAL[String(g.vendor || '').trim().toLowerCase()] || '')
  const model = rawName
    .replace(/\(\s*(?:tm|r)\s*\)/gi, ' ')
    .replace(/[®™©]/g, ' ')
    .replace(/^(?:nvidia|amd|intel)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!model) return ''
  const vramGB = Number(g.vramGB) > 0 ? Math.round(Number(g.vramGB)) : vramCapacityGB(Number(g.vramMB) || 0)
  const cap = vramGB > 0 && !/\b\d+\s*G(?:B)?\b/i.test(model) ? ` ${vramGB}G` : ''
  return `${vendor ? vendor + ' ' : ''}${model}${cap}`.trim()
}

/** 挑主显卡：独显优先，其次按 NVIDIA > AMD > Intel，虚拟设备不算 */
export function primaryGpu(gpus) {
  const real = (gpus || []).filter((g) => g && !g.virtual && g.vendor)
  const rank = { nvidia: 0, amd: 1, intel: 2, qualcomm: 3 }
  real.sort((a, b) => (rank[a.vendor] ?? 9) - (rank[b.vendor] ?? 9))
  return real[0] || null
}

/* ------------------------------------------- NVIDIA 驱动模式（TCC / WDDM） */

/**
 * 探测 NVIDIA 显卡的驱动模式，用于解释「这张卡为什么不出现在 Vulkan 里」。
 *
 * 背景（实测 测试机）：NVIDIA Tesla T10，`nvidia-smi -q` 报
 *   Driver Model -> Current : TCC
 *   Display Attached : Yes / Display Active : Disabled
 * TCC（Tesla Compute Cluster）模式下显卡只走计算，**不进入显示适配器栈**，
 * 因此 Vulkan / D3D 枚举不到它 —— 但 CUDA 正常。默认情况下 Tesla 就是 TCC，
 * 要让它能被 Vulkan 用必须切 WDDM。
 *
 * 这个探测只是「解释原因」，任何失败都不能影响硬件探测主流程：
 * 没有 nvidia-smi、没有 NVIDIA 卡、命令报错 —— 一律返回空数组。
 *
 * 1.9.5：同一次调用顺带取 ECC 状态。ECC 校验区会吃掉 1/16 显存
 * （标称 16GB 的 Tesla 卡开 ECC 后只报 15360 MiB），是「显存少 1G」的直接原因，
 * 所以必须和驱动模式一起探测，才能在界面上解释清楚。
 *
 * @returns {Promise<Array<{
 *   name: string, driverModel: string, displayActive: boolean|null,
 *   eccSupported: boolean|null, eccEnabled: boolean|null
 * }>>}
 */
export async function detectNvidiaDriverModels(opts = {}) {
  const exec = opts.execFile || execFile
  // 一个查询同时拿驱动模式与 ECC，避免多起一个 nvidia-smi（它启动本身就要几百毫秒）。
  // ecc.mode.current 在不支持 ECC 的消费级卡上会报 `[N/A]` 或 `[Not Supported]`。
  //
  // 1.9.13：加上 `pci.bus_id` 与 `pci.device_id`。
  // 这是「精确配对」的钥匙：Windows 侧每张卡都能拿到 LocationInfo（总线/设备/功能），
  // 用 bus_id 就能把两边钉到同一张物理卡上，不必再靠型号名互相猜。
  // device_id 里的 `0x1E3710DE` 后 4 位十六进制（1E37）是**物理设备号**，是型号的硬证据。
  const out = await new Promise((resolve) => {
    exec('nvidia-smi', ['--query-gpu=name,pci.bus_id,pci.device_id,driver_model.current,display_active,ecc.mode.current,ecc.mode.pending,memory.total', '--format=csv,noheader'], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      resolve(err && !stdout ? '' : String(stdout || ''))
    })
  })
  if (!out) return []
  const list = []
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    // 形如 `Tesla T10, 00000000:07:00.0, 0x1E3710DE, TCC, Disabled, Enabled`
    // 或 `NVIDIA GeForce RTX 4090, 00000000:01:00.0, 0x268410DE, WDDM, Enabled, [N/A]`
    const parts = line.split(',').map((x) => x.trim())
    if (parts.length < 4) continue
    const name = parts[0]
    const busId = parts[1] || ''
    const deviceId = parts[2] || ''
    const model = (parts[3] || '').toUpperCase()
    if (!name || (model !== 'TCC' && model !== 'WDDM')) continue
    const display = /^(enabled|yes|active)$/i.test(parts[4] || '') ? true
      : /^(disabled|no|inactive)$/i.test(parts[4] || '') ? false : null
    // ECC：`Enabled` / `Disabled` 都是「这块卡支持 ECC 且当前是某状态」；
    // `[N/A]`、`[Not Supported]`、空 → 这块卡没有 ECC 功能（消费级卡）。
    // 注意 eccSupported 不能等于 eccEnabled：ECC 关闭时仍然「支持 ECC」，
    // 只是当前没开，界面要显示 ECC OFF 而不是什么都不显示。
    const eccRaw = String(parts[5] || '').trim()
    const eccEnabled = /^enabled$/i.test(eccRaw) ? true
      : /^disabled$/i.test(eccRaw) ? false : null
    // ecc.mode.pending：刚改过 ECC 但还没重启时，current 仍是旧值、pending 是新值。
    // 用户实测正是这种状态（Current: Enabled / Pending: Disabled）——
    // 他以为已经关了，显存却还占着，界面必须说清「要重启才生效」。
    const pendingRaw = String(parts[6] || '').trim()
    const eccPending = /^enabled$/i.test(pendingRaw) ? true
      : /^disabled$/i.test(pendingRaw) ? false : null
    const memMatch = String(parts[7] || '').match(/(\d+)/)
    const vramMB = memMatch ? Number(memMatch[1]) : 0
    list.push({
      name,
      // 归一成 `bus:device.function`（去掉 nvidia-smi 的 `00000000:` 域前缀），
      // 便于和 Windows LocationInfo 的「总线 N、设备 N、功能 N」直接比。
      busId: normalizeBusId(busId),
      // `0x1E3710DE` → `1E37`（NVIDIA 设备号是低 4 位十六进制）
      pciDevice: parseNvidiaDeviceId(deviceId),
      driverModel: model,
      displayActive: display,
      // true = 有 ECC 功能（无论开关）；null = 没有这个功能
      eccSupported: eccEnabled === null ? null : true,
      eccEnabled,
      // 与 eccEnabled 不同 = 改了还没重启，界面提示「重启后生效」
      eccPending,
      vramMB,
    })
  }
  return list
}

/** `00000000:07:00.0` → `7:0.0`；解析不了就返回空串（宁可不配对也不乱配） */
export function normalizeBusId(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/(?:[0-9a-f]{4,8}:)?([0-9a-f]{1,2}):([0-9a-f]{1,2})\.([0-7])$/i)
  if (!m) return ''
  return `${parseInt(m[1], 16)}:${parseInt(m[2], 16)}.${parseInt(m[3], 10)}`
}

/** `0x1E3710DE` / `1E3710DE` → `1E37`（NVIDIA 设备号取低 4 位十六进制） */
export function parseNvidiaDeviceId(raw) {
  const s = String(raw || '').trim().replace(/^0x/i, '')
  if (!/^[0-9a-f]{8}$/i.test(s)) return ''
  return s.slice(0, 4).toUpperCase()
}

/** PNPDeviceID 里的 `DEV_1E37` → `1E37`；非 PCI 设备返回空串 */
export function parsePnpDeviceId(pnp) {
  const m = String(pnp || '').match(/DEV_([0-9A-F]{4})/i)
  return m ? m[1].toUpperCase() : ''
}

/**
 * 把 PnP 的 LocationInfo / BusNumber 解析成 `bus:dev.fn`。
 *
 * 实测三种数据形态：
 *   LocationInfo: `PCI 总线 7、设备 0、功能 0`   ← 中文系统（Get-PnpDeviceProperty）
 *   LocationInfo: `PCI bus 7, device 0, function 0` ← 英文系统（Get-PnpDeviceProperty）
 *   LocationInfo: `@System32\drivers\pci.sys,#65536;PCI bus %1, device %2, function %3;(7,0,0)`
 *                                             ← 注册表原始值（1.9.79 起 detectHardware 直接读它，比 PnP API 快 300 倍）
 *   BusNumber:    `7`                          ← 兜底：只有总线号
 *
 * 解析不出来就返回空串——**宁可不配对，也不猜一个**。
 * 只有总线号时给出 `7:?` 这种半成品没有配对价值，所以同样返回空串。
 *
 * @param {{location?: string, bus?: string}} entry
 * @returns {string} 形如 `7:0.0`
 */
export function parseWindowsLocation(entry) {
  const info = String((entry && entry.location) || '')
  // 1.9.79：注册表形态。末尾的 (bus,dev,fn) 是实际值，前面只是 INF 资源模板
  // （本地化只翻译模板文案，三元组不变）。不先剥掉它的话下面的宽松正则会把
  // 模板里的 %1/%2/%3 之外的东西当数字，解析出错误位置——那比返回空串更糟。
  const res = /\((\d+),(\d+),(\d+)\)\s*$/.exec(info)
  if (res) {
    const bus = Number(res[1])
    const dev = Number(res[2])
    const fn = Number(res[3])
    if (Number.isFinite(bus) && Number.isFinite(dev) && Number.isFinite(fn)) return `${bus}:${dev}.${fn}`
  }
  const m = info.match(/(\d+)\D+?(\d+)\D+?(\d+)\s*$/)
  if (m) {
    const bus = Number(m[1])
    const dev = Number(m[2])
    const fn = Number(m[3])
    if (Number.isFinite(bus) && Number.isFinite(dev) && Number.isFinite(fn)) return `${bus}:${dev}.${fn}`
  }
  // LocationInfo 缺失但 BusNumber 有值：给不出 device/function，无法与 nvidia-smi 精确比对
  return ''
}

/**
 * NVIDIA PCI 设备号 → 型号名（**只用于解释冲突，不用于判定**）。
 *
 * 为什么需要这张表：对端实测（测试机）
 *   nvidia-smi : Tesla T10, bus 07:00.0, pci.device_id 0x1E3710DE
 *   Windows    : NVIDIA Tesla T4, PNPDeviceID PCI\VEN_10DE&DEV_1E37&...
 * 两边设备号**都是 1E37**，而这正是 T10 的设备号——驱动把它标成了 T4。
 *
 * 所以「谁是准的」不是靠选一个来源，而是靠设备号这个物理事实。
 * 这张表只收录**有把握**的型号；查不到就返回空串，调用方按用户要求回退到驱动名。
 * 不要为了“看起来完整”往里塞不确定的条目。
 */
export const NVIDIA_PCI_MODELS = {
  '1E37': 'Tesla T10',
  '1EB8': 'Tesla T4',
  '1EB6': 'Tesla V100-SXM3-32GB',
  '1DB5': 'Tesla V100-PCIE-32GB',
  '1DB6': 'Tesla V100-PCIE-32GB',
  '1DF6': 'Tesla V100-SXM2-32GB',
  '1D81': 'Tesla V100-SXM2-16GB',
  '20B0': 'Tesla A100-SXM4-40GB',
  '20B2': 'Tesla A100-SXM4-40GB',
  '20F1': 'Tesla A100-PCIE-40GB',
  '26B9': 'Tesla A10',
  '25B6': 'Tesla A16',
  '2230': 'Tesla A30',
  '2235': 'Tesla A40',
  '26BA': 'Tesla A10G',
  '2330': 'Tesla H100-PCIE',
  '2331': 'Tesla H100-SXM5',
  '2332': 'Tesla H100-SXM5',
  '2335': 'Tesla H100-NVL',
  '2321': 'Tesla H800',
  '2339': 'Tesla L40S',
  '26B5': 'Tesla L4',
  '26B7': 'Tesla L40',
  '1EB0': 'Tesla P40',
  '1EB1': 'Tesla P4',
  '1BB3': 'Tesla P40',
  '1BB4': 'Tesla P4',
}

/**
 * 三方核对：Windows 驱动名 / nvidia-smi 名 / PCI 设备号。
 *
 * 判定顺序（阶梯验证）：
 *   1. 先按 **PCI 总线位置** 把两路数据钉到同一张物理卡（busId 精确相等才算配上）；
 *      配不上就不做任何断言，返回的空数组不会造成误导。
 *   2. 配上了之后，比较两边的型号名。名字一致 → 无异常，不入结果（用户要求「平时保持静默」）。
 *   3. 名字不一致 → 这是**兼容性安装**，如实报三方数据。
 *      型号结论优先用 PCI 设备号（物理事实）；表里没有就按用户选择回退到 nvidia-smi 的驱动名。
 *
 * 注意：这里**不修改任何东西**，只产出解释性数据给界面显示。
 *
 * @param {Array} gpus    detectHardware 的显卡清单（含 busId / pciDevice）
 * @param {Array} nvidia  detectNvidiaDriverModels 的结果（含 busId / pciDevice）
 * @returns {Array<{
 *   busId: string,                       // `7:0.0`
 *   windowsName: string,                 // Windows 报的名字（驱动 DeviceDesc）
 *   smiName: string,                     // nvidia-smi 报的名字
 *   pciDevice: string,                   // `1E37`
 *   authoritative: string,               // 结论型号
 *   source: 'pci'|'smi-report',          // 结论来自哪里
 *   mismatch: boolean,                   // 两路名字是否不一致
 *   driverModel: string,                 // TCC / WDDM
 * }>}
 */
export function detectNvidiaModelMismatch(gpus, nvidia) {
  const list = Array.isArray(nvidia) ? nvidia : []
  if (!list.length) return []
  const wins = (Array.isArray(gpus) ? gpus : [])
    .filter((g) => g && !g.virtual && g.vendor === 'nvidia')
  const norm = (s) => String(s || '')
    .toLowerCase()
    .replace(/nvidia|\(tm\)|\(r\)|[®™]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  // 型号词的宽松判等：`tesla t10` vs `tesla t10` ✓；`nvidia tesla t4` vs `tesla t10` ✗
  const sameModel = (a, b) => {
    const x = norm(a)
    const y = norm(b)
    if (!x || !y) return false
    return x === y || x.includes(y) || y.includes(x)
  }
  const out = []
  for (const nv of list) {
    const smiName = String(nv.name || '')
    if (!smiName) continue
    // ---- 第 1 步：按 PCI 位置精确配对 ----
    // 优先用 busId；没有 busId 时才退回「本机只有一张 NVIDIA 卡」这种唯一性兜底，
    // 绝不按型号名去猜（型号名正是冲突的那一项）。
    let hit = null
    const nvBus = String(nv.busId || '')
    if (nvBus) hit = wins.find((g) => String(g.busId || '') === nvBus) || null
    if (!hit && !nvBus && wins.length === 1) hit = wins[0]
    if (!hit) continue // 配不上 → 不下结论

    const windowsName = String(hit.name || '')
    const pciDevice = String(nv.pciDevice || hit.pciDevice || '').toUpperCase()
    const mismatch = !sameModel(windowsName, smiName)
    // 用户要求「只在冲突时提示，平时保持静默」→ 名字一致就不入结果
    if (!mismatch) continue
    // ---- 第 3 步：PCI 设备号裁决，查不到回退到 nvidia-smi 的报法 ----
    const byPci = pciDevice ? NVIDIA_PCI_MODELS[pciDevice] : ''
    out.push({
      busId: nvBus,
      windowsName,
      smiName,
      pciDevice,
      authoritative: byPci || smiName,
      source: byPci ? 'pci' : 'smi-report',
      mismatch: true,
      driverModel: String(nv.driverModel || ''),
    })
  }
  return out
}

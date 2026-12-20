/**
 * 实时负载采集（1.9.19）
 *
 * 目的：侧边栏「NPU」图标要随推理负载实时变化，用户一眼能看出
 * 「现在有没有在跑、压到多少」。需求原话：
 *   「看看插件一栏，能否做个负载体现，实时显示当前框架或者推理框架的负载压力」
 *
 * 设计要点：
 *
 * 1. **必须是真的**。没有数据就报「未知」，绝不编造一个好看的数字。
 *    用户会拿它判断「是不是卡住了」，假数据比不显示更糟。
 *
 * 2. **按后端选数据源**，因为三种框架的可用指标完全不同：
 *      - llamacpp-cuda / llamacpp-* + NVIDIA 卡 → `nvidia-smi --query-gpu`
 *        （利用率、显存、温度、功耗都有，一次调用全拿）
 *      - AMD GPU（Vulkan/ROCm）→ Windows 性能计数器 `\GPU Engine(*)\Utilization Percentage`
 *        （按 pid+engine 分实例，需要聚合；没有显存/温度）
 *      - AMD NPU（flm）→ **没有公开的利用率接口**。只有 flm 自己的忙碌状态。
 *        如实标注 `source: 'busy-only'`，界面显示「运行中」而不是百分比。
 *
 * 3. **开销要小**。侧边栏是常驻渲染的，不能每次刷新都起子进程：
 *      - 结果默认缓存 2000ms（`LOAD_CACHE_MS`）
 *      - 只在「有槽位在跑」时才去采硬件；全空闲直接返回 idle，不起进程
 *      - 并发的重复请求合并成一次（`pending` 单飞）
 *
 * 4. **绝不阻塞事件循环**。所有子进程调用带超时 + 异常兜底，
 *    任何失败都降级成 `available:false`，不让自检/面板因此报错。
 */
import { execFile } from 'node:child_process'

/** 负载快照缓存时长：侧边栏 2s 一次足够了，再快也没有意义（硬件计数器本身 ~1s 粒度） */
export const LOAD_CACHE_MS = 2000
/** 单次采集的硬超时：nvidia-smi 冷启动最慢见过 ~600ms，给足 4s 但不许更久 */
const PROBE_TIMEOUT_MS = 4000

/**
 * 聚合 Windows GPU Engine 计数器。
 *
 * 这个计数器有两个坑，必须处理，否则算出来的数字是错的：
 *
 * 1. **按 pid 分实例**：同一块卡上每个进程每个引擎各一行
 *    （`pid_29272_luid_0x..._phys_0_eng_0_engtype_3d`）。直接把所有行的
 *    CookedValue 加起来会**远超 100%**（实测 354 个实例）。
 *    正确做法是按 `luid + phys + eng` 分组取每组的和，再对各引擎取最大
 *    或按引擎语义加权 —— 这里取「最忙的那个引擎」作为该卡负载，
 *    因为 3d/compute 才是推理真正压的引擎。
 *
 * 2. **实例名里有 luid**：多卡时必须按 luid 区分，
 *    否则集显独显的负载会被混在一起。
 *
 * @param {string} stdout  `Get-Counter` 的 JSON 输出
 * @returns {{util:number|null, byEngine:object}}
 */
export function aggregateGpuCounters(stdout) {
  let parsed = null
  try {
    parsed = JSON.parse(String(stdout || ''))
  } catch {
    return { util: null, byEngine: {} }
  }
  const samples = (Array.isArray(parsed) ? parsed[0] : parsed)?.CounterSamples
  if (!Array.isArray(samples)) return { util: null, byEngine: {} }

  // 分组键：同一块卡（luid+phys）的同一个引擎类型
  const groups = new Map()
  for (const s of samples) {
    const name = String(s.InstanceName || s.Path || '')
    if (!name) continue
    const v = Number(s.CookedValue)
    if (!Number.isFinite(v) || v < 0) continue
    // 从实例名里抠出 luid / phys / eng / engtype
    const luid = (name.match(/luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i) || [])[1] || 'luid0'
    const phys = (name.match(/_phys_(\d+)/) || [])[1] || '0'
    const eng = (name.match(/_eng_(\d+)/) || [])[1] || '0'
    const etype = (name.match(/_engtype_([a-z0-9]+)/i) || [])[1] || 'other'
    const key = `${luid}|${phys}|${eng}|${etype}`
    groups.set(key, (groups.get(key) || 0) + v)
  }
  if (!groups.size) return { util: null, byEngine: {} }

  // 同一引擎实例是多个进程之和，理论上可 >100%，按 100 截断；
  // 然后按引擎类型归并，取最忙的那类作为整体负载。
  const byEngine = {}
  for (const [key, sum] of groups) {
    const etype = key.split('|')[3]
    const capped = Math.min(100, sum)
    byEngine[etype] = Math.max(byEngine[etype] || 0, capped)
  }
  // 推理真正吃的是 3d / compute；copy 是显存搬运，不当作主负载
  const preferred = ['compute', '3d', '3drender', 'video', 'copy']
  let util = null
  for (const p of preferred) {
    const hit = Object.keys(byEngine).find((k) => k.toLowerCase().includes(p))
    if (hit && byEngine[hit] > 0) { util = byEngine[hit]; break }
  }
  if (util === null) util = Math.max(...Object.values(byEngine), 0)
  return { util: Math.round(util * 10) / 10, byEngine }
}

/** 跑一个命令，返回 stdout；失败/超时一律空串（调用方据此降级） */
function run(cmd, args, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
        resolve(err && !stdout ? '' : String(stdout || ''))
      })
    } catch {
      resolve('')
    }
  })
}

/**
 * NVIDIA：一次 `nvidia-smi` 拿全利用率/显存/温度/功耗。
 * 解析 CSV 时注意 `[N/A]`（消费卡不支持某些字段）要被当成 null，不是 0——
 * 否则界面会显示「温度 0°C」这种明显的假数据。
 */
export function parseNvidiaSmi(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/)[0] || ''
  if (!line) return null
  const p = line.split(',').map((x) => x.trim())
  if (p.length < 3) return null
  const num = (x) => {
    if (x === undefined) return null
    if (/^\[?\s*(n\/a|not supported)\s*\]?$/i.test(x)) return null
    const v = Number(x)
    return Number.isFinite(v) ? v : null
  }
  return {
    util: num(p[0]),
    memUtil: num(p[1]),
    memUsedMB: num(p[2]),
    memTotalMB: num(p[3]),
    tempC: num(p[4]),
    powerW: num(p[5]),
  }
}

/**
 * 从 nvidia-smi 的原始输出构造统一负载对象。
 * `memTotalMB` 为 0 时不能拿来做除法（会 NaN），要单独判。
 */
function nvidiaLoad(parsed) {
  const vram = parsed.memTotalMB && parsed.memUsedMB !== null
    ? Math.round((parsed.memUsedMB / parsed.memTotalMB) * 1000) / 10
    : null
  return {
    available: true,
    source: 'nvidia-smi',
    util: parsed.util,
    vramPct: vram,
    vramUsedMB: parsed.memUsedMB,
    vramTotalMB: parsed.memTotalMB,
    tempC: parsed.tempC,
    powerW: parsed.powerW,
  }
}

export function createLoadMonitor(opts = {}) {
  const exec = opts.execFile || execFile
  const log = opts.log || (() => {})
  /** @type {{at:number, load:object}|null} */
  let cache = null
  /** 采集飞行中的 promise（单飞，避免侧边栏并发打爆） */
  let pending = null

  const runCmd = (cmd, args, timeoutMs = PROBE_TIMEOUT_MS) => new Promise((resolve) => {
    try {
      exec(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
        resolve(err && !stdout ? '' : String(stdout || ''))
      })
    } catch {
      resolve('')
    }
  })

  /**
   * 采集当前负载。
   *
   * @param {object} ctx
   * @param {string} ctx.backend  当前框架 id（llamacpp-cuda / flm / ...）
   * @param {boolean} ctx.running 是否有槽位在跑（决定要不要采硬件）
   * @param {number} ctx.busy     全局正在处理的请求数（R-15 计数器，真实值）
   * @param {boolean} ctx.force   跳过缓存
   */
  async function sample(ctx = {}) {
    const now = Date.now()
    if (!ctx.force && cache && now - cache.at < LOAD_CACHE_MS) return cache.load
    if (pending) return pending
    pending = (async () => {
      try {
        const load = await collect(ctx)
        cache = { at: Date.now(), load }
        return load
      } catch (e) {
        log(`负载采集失败（已降级）：${(e && e.message) || e}`)
        const load = { available: false, reason: 'probe-failed', util: null, busy: Number(ctx.busy) || 0 }
        cache = { at: Date.now(), load }
        return load
      } finally {
        pending = null
      }
    })()
    return pending
  }

  async function collect(ctx) {
    const busy = Number(ctx.busy) || 0
    const running = !!ctx.running
    const backend = String(ctx.backend || '')

    // 全空闲：不起任何子进程，直接报 idle。
    // 侧边栏每秒都在看这个值，空闲期占 CPU 是不可接受的。
    if (!running && busy === 0) {
      return { available: true, source: 'idle', util: 0, busy: 0, running: false, load: 'idle' }
    }

    const base = { busy, running: true, load: busy > 0 ? 'busy' : 'ready' }

    // ① FLM / OGA（NPU）：没有公开利用率接口，如实说明
    if (backend === 'flm' || backend === 'amd-hybrid') {
      return {
        ...base,
        available: true,
        source: 'busy-only',
        // 关键：不编造百分比。NPU 侧只能观测到"有没有请求在跑"，
        // 真实算力占用需要 xrt-smi 且 AMD 未提供稳定接口。
        util: null,
        note: 'NPU 无公开利用率接口，仅显示运行状态',
      }
    }

    // ② NVIDIA 卡：优先 nvidia-smi（信息最全）
    if (await hasNvidia()) {
      const out = await runCmd('cmd', ['/c', 'nvidia-smi --query-gpu=utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits'])
      const parsed = parseNvidiaSmi(out)
      if (parsed) return { ...base, ...nvidiaLoad(parsed) }
    }

    // ③ 其他（AMD GPU）：Windows 性能计数器
    const gpu = await gpuCounterUtil()
    if (gpu !== null) {
      return { ...base, available: true, source: 'gpu-counter', util: gpu, vramPct: null }
    }

    // ④ 全都拿不到：如实报未知
    return { ...base, available: false, reason: 'no-metric', util: null, note: '当前框架没有可读的利用率指标' }
  }

  /** 有 NVIDIA 卡才去问 nvidia-smi（AMD 机器零开销） */
  let nvCache = null
  async function hasNvidia() {
    if (nvCache !== null && Date.now() - nvCache.at < 60000) return nvCache.ok
    const out = await runCmd('cmd', ['/c', 'nvidia-smi --query-gpu=name --format=csv,noheader'])
    const ok = !!String(out).trim()
    nvCache = { at: Date.now(), ok }
    return ok
  }

  /** Windows GPU Engine 计数器 → 最忙引擎的利用率 */
  async function gpuCounterUtil() {
    const ps = [
      '$ErrorActionPreference="SilentlyContinue"',
      '$s = Get-Counter "\\GPU Engine(*)\\Utilization Percentage" -MaxSamples 1',
      'if(-not $s){ "[]"; exit }',
      '$s.CounterSamples | Select-Object InstanceName,CookedValue | ConvertTo-Json -Compress',
    ].join('; ')
    const out = await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], 6000)
    const raw = String(out || '').trim()
    if (!raw) return null
    // ConvertTo-Json 在只有一个样本时返回对象而不是数组，两种都要吃得下
    let arr
    try {
      const j = JSON.parse(raw)
      arr = Array.isArray(j) ? j : [j]
    } catch {
      return null
    }
    if (!arr.length) return null
    const agg = aggregateGpuCounters(JSON.stringify({ CounterSamples: arr.map((x) => ({ InstanceName: x.InstanceName, CookedValue: x.CookedValue })) }))
    return agg.util
  }

  return {
    sample,
    /** 供测试用：清掉缓存 */
    reset: () => { cache = null; pending = null; nvCache = null },
    /** 供面板显示"多久前的数据" */
    lastAt: () => (cache ? cache.at : 0),
  }
}

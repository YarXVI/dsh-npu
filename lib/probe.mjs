/**
 * 环境与健康探测。
 *
 * 面板「现在能不能用」只认这里产出的 health items：
 *   { id, label, state: 'ok'|'warn'|'fail', detail, fix?: {suffix, body?, label} }
 * 结果 30s 缓存（`health({force:true})` 跳过缓存），避免面板每次刷新都扫盘/起 PowerShell。
 *
 * 同时提供 FLM 已安装模型清单（`flm list` 失败时退回 model_list.json + 扫目录）。
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { sanitizeApiToken, isLoopbackHost } from './config.mjs'
import { detectHardware } from './detect.mjs'
import { installed as runtimeInstalled, RUNTIMES } from './runtimes.mjs'
import { mapInventory, compareBinding, bindingLabel } from './devices.mjs'
import { runtimesDir } from './paths.mjs'

export const HEALTH_IDS = [
  'config', 'dataRoot', 'npu', 'gpu', 'device', 'flm', 'runtime', 'port', 'models', 'log', 'hybrid',
  // 审计 DEP-05/R-01/R-02/DEP-06：Job Object、绑定/token、面板路由必须进自检
  'security', 'job', 'panel',
]
export const DEFAULT_CACHE_MS = 30000

const isUnc = (p) => /^(?:\\\\|\/\/)/.test(String(p || '').trim())
const isFile = (p) => { const s = String(p || '').trim(); if (!s || isUnc(s)) return false; try { return fs.statSync(s).isFile() } catch { return false } }
const isDir = (p) => { const s = String(p || '').trim(); if (!s || isUnc(s)) return false; try { return fs.statSync(s).isDirectory() } catch { return false } }

/* ------------------------------------------------------ FLM 模型清单 */

/** flm.exe 旁边的 model_list.json：把「目录名 → 模型 tag」映出来 */
export function readFlmCatalog(exe) {
  if (!exe || !isFile(exe)) return []
  const file = path.join(path.dirname(exe), 'model_list.json')
  let j = null
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return [] }
  const out = []
  const families = (j && j.models) || {}
  for (const [family, versions] of Object.entries(families)) {
    for (const [ver, meta] of Object.entries(versions || {})) {
      out.push({
        id: `${family}:${ver}`,
        dirName: (meta && meta.name) || '',
        ctx: Number(meta && meta.default_context_length) || 0,
        labels: [meta && meta.details && meta.details.family, meta && meta.details && meta.details.parameter_size].filter(Boolean),
      })
    }
  }
  return out
}

/** 问 flm 要已安装模型清单；失败就回空数组（设置面板会提示手动填） */
export function flmListModels(exePath, env) {
  return new Promise((resolve) => {
    let out = ''
    let child
    try {
      child = spawn(exePath || 'flm', ['list', '--filter', 'installed', '-j'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...(env || {}) },
      })
    } catch { resolve([]); return }
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve([]) }, 15000)
    child.stdout.on('data', (c) => { out += c })
    child.on('error', () => { clearTimeout(timer); resolve([]) })
    child.on('close', () => {
      clearTimeout(timer)
      try {
        const j = JSON.parse(out)
        resolve((j.models || []).map((m) => ({
          id: m.model,
          size: m.size,
          ctx: m.default_context_length,
          labels: m.label || [],
          installed: !!m.installed,
        })))
      } catch { resolve([]) }
    })
  })
}

/**
 * FLM 已安装模型清单：
 * 先问 `flm list --filter installed`；如果 FLM 自己的模型路径和插件的 flmDir 不一致
 * （升级/迁移后很常见），退回读它安装目录里的 model_list.json + 扫 flmDir 的模型文件夹。
 */
export async function listFlmInstalled(opts = {}) {
  const exe = isFile(String(opts.flmExe || '')) ? opts.flmExe : ''
  const backend = opts.backend || null
  if (exe) {
    let env = {}
    try { env = backend && typeof backend.flmSpawnEnv === 'function' ? backend.flmSpawnEnv() : {} } catch { env = {} }
    const list = await flmListModels(exe, env)
    if (list.length) return list
  }
  let dir = ''
  try { dir = backend && typeof backend.flmDir === 'function' ? backend.flmDir() : '' } catch { dir = '' }
  if (!dir) return []
  let top = []
  try { top = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { /* 没模型 */ }
  const isModelDir = (d) => {
    try {
      return fs.readdirSync(d).some((n) => /^(model\.q4nx|configuration\.json|config\.json)$/i.test(n))
    } catch { return false }
  }
  const dirs = []
  for (const name of top) {
    const full = path.join(dir, name)
    if (isModelDir(full)) dirs.push(name)
    else {
      try {
        for (const e of fs.readdirSync(full, { withFileTypes: true })) {
          if (e.isDirectory() && isModelDir(path.join(full, e.name))) dirs.push(e.name)
        }
      } catch { /* ignore */ }
    }
  }
  const byDir = new Map(readFlmCatalog(exe).map((c) => [c.dirName.toLowerCase(), c]))
  return dirs.map((d) => {
    const hit = byDir.get(d.toLowerCase())
    if (hit) return { id: hit.id, size: 0, ctx: hit.ctx, labels: hit.labels, installed: true }
    return { id: d.replace(/-NPU\d+$/i, '').toLowerCase(), size: 0, ctx: 0, labels: [], installed: true }
  })
}

/* ---------------------------------------------------------- 端口探测 */

export function checkPortFree(port, host = '127.0.0.1') {
  const p = Number(port) || 0
  if (!p) return Promise.resolve(true)
  return new Promise((resolve) => {
    const srv = net.createServer()
    let done = false
    const finish = (free) => {
      if (done) return
      done = true
      try { srv.close() } catch { /* ignore */ }
      resolve(free)
    }
    srv.once('error', (e) => finish(!(e && e.code === 'EADDRINUSE')))
    srv.once('listening', () => finish(true))
    try { srv.listen(p, host) } catch { finish(true) }
  })
}

/* ------------------------------------------------------------ 探测主体 */

/**
 * @param {{
 *   getConfig: () => object,
 *   configFile?: () => string,
 *   getBackend?: () => object|null,
 *   getSupervisor?: () => object|null,
 *   getLogFile?: () => string,
 *   getHybrid?: () => object|null,
 *   getModels?: () => Promise<object>|object,
 *   detect?: () => Promise<object>,
 *   checkPort?: (port:number, host:string) => Promise<boolean>,
 *   getPanelMounted?: () => boolean|null,   // 审计 DEP-06：面板路由是否已挂载
 *   getSecurity?: () => object|null,        // 审计 R-01/R-02：{ exposure, tokenHint, jobObject, panelMounted }
 *   getConfigDrift?: () => string[],        // 审计 HC-03：与 profile patch 不一致的业务键
 *   log?: Function,
 *   now?: () => number,
 *   cacheMs?: number,
 * }} opts
 */
export function createProbe(opts = {}) {
  const getConfig = opts.getConfig || (() => ({}))
  const getBackend = opts.getBackend || (() => null)
  const getSupervisor = opts.getSupervisor || (() => null)
  const getLogFile = opts.getLogFile || (() => '')
  const getHybrid = opts.getHybrid || (() => null)
  const getPanelMounted = typeof opts.getPanelMounted === 'function' ? opts.getPanelMounted : null
  const getSecurity = typeof opts.getSecurity === 'function' ? opts.getSecurity : null
  const getConfigDrift = typeof opts.getConfigDrift === 'function'
    ? opts.getConfigDrift
    : (typeof opts.getDrift === 'function' ? opts.getDrift : null)
  // 1.9.14：把 cacheDir 传给 detectHardware，让它能读核显显存的磁盘缓存
  // （dxdiag 一次 19 秒，绝不能在探测路径上跑，只能读缓存）。
  function safeDataRoot() {
    try { return String((getConfig() || {}).dataRoot || '') } catch { return '' }
  }
  const detect = opts.detect || (() => detectHardware({ cacheDir: safeDataRoot() }))
  const checkPort = opts.checkPort || checkPortFree
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const cacheMs = Number(opts.cacheMs) >= 0 ? Number(opts.cacheMs) : DEFAULT_CACHE_MS
  let cache = null
  let generation = 0
  let buildSeq = 0
  let appliedSeq = 0

  function invalidate(invOpts = {}) {
    cache = null
    generation += 1
    // 1.9.14：面板「重新探测」要能刷新核显显存（dxdiag 结果有缓存，
    // 否则用户改了 BIOS 显存分配后点重新探测也看不到变化）。
    // 第六轮 R6-RT-04：普通配置失效（generation 递增）不能顺手删掉 dxdiag 缓存，
    // 只有显式传 { hardware: true } 的手动重新探测才清硬件缓存；否则会退化成“仅专用显存”。
    if (invOpts && invOpts.hardware === true) {
      try { if (typeof opts.invalidateDetect === 'function') opts.invalidateDetect() } catch { /* 刷新失败不影响自检 */ }
    }
  }

  function gpuSummary(mapped) {
    const real = (mapped.gpus || []).filter((g) => g && !g.virtual && g.vendor)
    if (!real.length) return '未探测到可用 GPU（llama.cpp 会回退 CPU）'
    const parts = real.map((g) => {
      const ids = [...new Set((g.devices || []).filter((d) => d && d.matched !== false).map((d) => d.id))]
      return `${g.name}${ids.length ? '（' + ids.join(' / ') + '）' : ''}`
    })
    return parts.join(' · ') + (mapped.multiVendor ? '；跨厂商：一次推理只用其中一张卡，不能把同一模型切开用' : '')
  }

  function item(id, label, state, detail, action) {
    const out = { id, label, state, detail: String(detail || '') }
    // 契约：fix 必须是 POST 端点（「一键修复」直接 POST）；只读的查看/跳转放 go，客户端切页签，
    // 否则 POST 一个 GET 端点就会得到 `unknown endpoint`。
    if (action && typeof action === 'object' && action.go) {
      out.go = String(action.go)
      if (action.label) out.goLabel = String(action.label)
    } else if (action) {
      out.fix = action
    }
    return out
  }

  /**
   * 1.9.12：**能力感知自检**。
   *
   * 用户要求（原话）：「好多非必要显示的信息，比如未探测到 NPU、FLM 可执行文件等都显示注意
   * 然后排在自检框内，应该匹配设备实际情况，哪些显示哪些不显示」。
   *
   * 对端（测试机）是纯 GPU 机器，没有 NPU，但自检把
   * 「未探测到 NPU」「未找到 flm.exe」都标成 warn 塞进「需注意」——
   * 这两项在这台机器上**永远不可能是 ok**，于是「需注意」里永远挂着两条无法消除的噪音。
   *
   * 处理原则：
   *   - 本机**不具备该能力**（没有对应硬件）→ 标 `skipped`，从「需注意」里移出去，
   *     折叠在「展开全部」里如实列出（不隐藏事实，只是不报警）。
   *   - 本机**具备能力但没配好**（有 NPU 却没装 flm、有 N 卡却没装 CUDA）→ 仍然是 warn，
   *     那才是真的要用户处理的问题。
   */
  const skippedItem = (id, label, detail) => item(id, label, 'skipped', detail)

  async function build() {
    const cfg = (() => { try { return getConfig() || {} } catch { return {} } })()
    const warnings = Array.isArray(cfg.configWarnings) ? cfg.configWarnings : []
    const items = []

    // 1. 配置文件（审计 HC-03：并入与 profile patch 的漂移告警）
    const configFile = typeof opts.configFile === 'function' ? opts.configFile() : ''
    const drift = (() => {
      try {
        const d = getConfigDrift ? getConfigDrift() : null
        return Array.isArray(d) ? d.filter((k) => typeof k === 'string' && k) : []
      } catch { return [] }
    })()
    const configHasIssue = warnings.length > 0 || drift.length > 0
    const configDetail = (() => {
      if (cfg.schema !== 2) return `${configFile || 'dsh-npu.json'}：schema 不是 v2（${cfg.schema ?? '缺失'}）`
      const parts = [configFile || 'dsh-npu.json']
      if (warnings.length) parts.push(`${warnings.length} 条自动修正，例：${warnings[0]}`)
      else parts.push('schema v2')
      if (drift.length) parts.push(`与 profile 默认不一致：${drift.join('、')}`)
      return parts.join(' · ')
    })()
    items.push(item(
      'config',
      '配置文件',
      cfg.schema === 2 ? (configHasIssue ? 'warn' : 'ok') : 'fail',
      configDetail,
      configHasIssue ? { go: 'settings', label: '查看配置' } : undefined,
    ))

    // 2. 数据根
    const dataRoot = String(cfg.dataRoot || '')
    if (!dataRoot) {
      items.push(item('dataRoot', '数据根', 'fail', '未确定数据根目录', { go: 'settings', label: '打开设置' }))
    } else if (isUnc(dataRoot)) {
      items.push(item('dataRoot', '数据根', 'fail', '拒绝 UNC 路径作为数据根（防凭据泄露）：' + dataRoot))
    } else {
      let okRoot = true
      let msg = ''
      try {
        fs.mkdirSync(dataRoot, { recursive: true })
        fs.accessSync(dataRoot, fs.constants.W_OK | fs.constants.R_OK)
      } catch (e) { okRoot = false; msg = (e && e.message) || String(e) }
      items.push(item('dataRoot', '数据根', okRoot ? 'ok' : 'fail', okRoot ? dataRoot : `${dataRoot} 不可读写：${msg}`))
    }

    // 3. NPU / 4. GPU（一次探测共用结果）
    let hw = null
    try { hw = await detect() } catch { hw = null }
    // 1.9.12：本机有没有 NPU 决定「FLM 相关项该报警还是该跳过」。
    // 探测失败时按「不确定」处理（不跳过，保住 warning，免得真有 NPU 却被静默）。
    const npuKnown = !!(hw && hw.available)
    /**
     * 1.9.79 修：FLM 的特判必须看「有没有 **AMD** NPU」，而不是「有没有 NPU」。
     *
     * Intel Core Ultra 的 AI Boost、Qualcomm 的 Hexagon 都会被 detectHardware 收进
     * npus（正则含 Neural|AI Boost），但它们跑不了 FastFlowLM（只支持 AMD XDNA2）。
     * 原来这里只看数组长度，于是这类机器上 flm 项永久 warn「未找到 flm.exe」，
     * 点「自动查找」也永远找不到 —— 和 1.9.12 想消灭的永久黄条是同一类问题。
     * 探测失败（npuKnown=false）时仍按「不确定」处理，保住 warning 不静默。
     */
    const hasNpu = npuKnown
      ? (Array.isArray(hw.npus) && hw.npus.some((n) => n && n.vendor === 'amd'))
      : true
    if (!hw || !hw.available) {
      items.push(item('npu', 'NPU', 'warn', '硬件探测失败（CIM/PnP 查询没有返回），点这里重新探测', { suffix: 'health/refresh', label: '重新探测' }))
      items.push(item('gpu', 'GPU', 'warn', '硬件探测失败（CIM/PnP 查询没有返回），点这里重新探测', { suffix: 'health/refresh', label: '重新探测' }))
    } else {
      const npus = Array.isArray(hw.npus) ? hw.npus : []
      // 1.9.12：无 NPU 是「本机没有这项能力」，不是「有问题」。
      // 标 skipped 让它从「需注意」里移出，但仍出现在「展开全部」里（如实，不隐藏）。
      items.push(npus.length
        ? item('npu', 'NPU', 'ok', npus.map((n) => n.name).join(' / '))
        : skippedItem('npu', 'NPU', '本机未检测到 NPU（FLM 需要 AMD XDNA2）；该项与 FastFlowLM 在本机不适用'))
      const gpus = Array.isArray(hw.gpus) ? hw.gpus : []
      const realGpus = gpus.filter((g) => g && !g.virtual && g.vendor)
      // 1.8.0 多显卡：每张卡一行数据 + 每个后端下的设备号 + 跨厂商提示。
      // 设备清单来自 BackendService.deviceInventory()（带 10 分钟缓存）；取不到就只给物理卡。
      let inventory = []
      try {
        const backend = getBackend()
        const inv = backend && typeof backend.deviceInventory === 'function' ? await backend.deviceInventory() : null
        if (inv && Array.isArray(inv.inventory)) inventory = inv.inventory
      } catch { inventory = [] }
      // 1.9.5：把 ECC / 驱动模式一并带上——显存少 1G 的直接原因就是 ECC 校验区，
      // 面板要能就地显示 ECC ON/OFF，而不是只给个归一小了的容量数字。
      // 1.9.17：**必须**把型号裁决结果传进去，否则「驱动报 T4、实际是 T10」永远到不了界面。
      // 这里漏了参数 = `mapInventory` 的 displayName 逻辑形同虚设（连漏两版的真正原因）。
      const mapped = mapInventory({
        gpus,
        inventory,
        nvidiaDriverModels: Array.isArray(hw.nvidiaDriverModels) ? hw.nvidiaDriverModels : [],
        nvidiaModelMismatch: Array.isArray(hw.nvidiaModelMismatch) ? hw.nvidiaModelMismatch : [],
      })
      const gpuItem = item('gpu', 'GPU', realGpus.length ? 'ok' : 'warn', gpuSummary(mapped))
      // 结构化数据给面板分卡渲染（虚拟显示适配器保留但标 virtual，面板折叠显示，不再混进「可用」）。
      Object.assign(gpuItem, {
        gpus: mapped.gpus,
        backends: mapped.backends,
        multiVendor: mapped.multiVendor,
        deviceWarnings: mapped.warnings,
        vendors: mapped.vendors,
      })
      items.push(gpuItem)

      // 4.1 GPU 落点：绑定了哪张卡 / 实际落在哪张卡（llama.cpp 日志解析，只读，不额外起进程）。
      // 这是「双显卡把模型跑错卡」的兜底：静默回落到另一张卡或 CPU 时自检会红。
      try {
        const binding = cfg.deviceBinding || {}
        const bound = Object.keys(binding).filter((k) => binding[k])
        const slots = (getSupervisor().status().slots || [])
          .filter((s) => s && typeof s.backend === 'string' && s.backend.startsWith('llamacpp'))
        const running = slots.filter((s) => s.ready && s.device)
        if (running.length) {
          const problems = []
          const notes = []
          const unknown = []
          for (const s of running) {
            /**
             * 1.9.73 修 P1-2：**归不了因的证据不算数**。
             *
             * router 同组有多个模型时，汇总日志里的落卡证据属于哪个模型是分不清的；
             * 旧实现把整份汇总当成本槽位的，于是 CPU 上的模型会被别人的 33/33
             * 洗成「已上卡」，自检永远不会红。
             * 现在归不了因就如实说「证据不足以核验」，**不冒充 ok**。
             */
            if (s.device.ambiguous) { unknown.push(s.id); continue }
            const cmp = compareBinding(binding[s.backend], s.device)
            const actual = s.device.deviceName || s.device.deviceId || '未知设备'
            if (cmp.ok === false) problems.push(`${s.id}：${cmp.reason}`)
            else notes.push(`${s.id}：绑定 ${bindingLabel(s.backend, binding[s.backend])} → 实际 ${actual}${s.device.onGpu === false ? '（跑在 CPU 上）' : ''}`)
          }
          if (unknown.length) {
            notes.push(`${unknown.join(' / ')}：同组多个模型共用一个 router，日志无法归属到具体模型，落点证据不足（不算通过，也不算失败）`)
          }
          items.push(item('device', 'GPU 落点', problems.length ? 'fail' : 'ok', (problems.length ? problems : notes).join('；')))
        } else if (bound.length) {
          // 1.9.16：用户明确反馈「已经设置好对应 GPU，但自检仍然显示 GPU 落点问题」。
          //
          // 这是**误报**：绑定的意义是"启动时按这个设备拉起"，而此刻没有已加载的槽位——
          // 用户什么都没做错，只是还没启动。把"待验证"报成黄色「注意」等于天天催他。
          // 改成 `ok`：绑定本身已生效，落点核验在启动后才真正有意义（那时 running 分支会核验）。
          items.push(item('device', 'GPU 落点', 'ok',
            '已绑定 ' + bound.map((k) => bindingLabel(k, binding[k])).join(' / ') + '；启动推理后会核验实际落卡'))
        } else {
          // 始终给这一项：自检清单是固定顺序（HEALTH_IDS），也方便用户知道"自动"到底落在哪
          items.push(item('device', 'GPU 落点', 'ok', '未绑定设备：由后端/驱动自动选择；绑定后启动会核验实际落卡'))
        }
      } catch { /* 落点核验失败不能拖垮整个自检 */ }
    }

    // 5. FLM 可执行文件
    // 1.9.12：没有 NPU 的机器上，FLM 用不了，缺 flm.exe 是**正常的**，不该报「注意」。
    // 对端就是这样：exePath 指向 <oldFlmDir>\flm.exe（不存在），自检天天两条黄。
    const flmExe = String(cfg.flmExe || '')
    if (!hasNpu && npuKnown) {
      // 已配了可用 flm.exe 也可以显示出来（用户可能手动装了），但绝不报警
      const usable = !!flmExe && isFile(flmExe)
      items.push(skippedItem('flm', 'FLM 可执行文件',
        usable ? `${flmExe}（本机无 AMD NPU，FLM 不适用）` : '本机未检测到 AMD NPU，FastFlowLM 不可用；该项不参与自检告警'))
    } else if (!flmExe) {
      items.push(item('flm', 'FLM 可执行文件', 'warn', '未找到 flm.exe（可点自动查找，或直接填绝对路径）', { suffix: 'flm/detect', label: '自动查找 flm.exe' }))
    } else if (isFile(flmExe)) {
      items.push(item('flm', 'FLM 可执行文件', 'ok', flmExe))
    } else {
      items.push(item('flm', 'FLM 可执行文件', 'fail', `配置的 flm.exe 不存在：${flmExe}`, { suffix: 'flm/detect', label: '自动查找 flm.exe' }))
    }

    // 6. llama.cpp 运行时
    let runtimeRoot = ''
    try {
      const backend = getBackend()
      runtimeRoot = backend && backend.runtimeRoot ? backend.runtimeRoot : ''
    } catch { runtimeRoot = '' }
    if (!runtimeRoot) {
    try { runtimeRoot = runtimesDir(dataRoot) } catch { runtimeRoot = '' }
    }
    const installedList = Object.keys(RUNTIMES).filter((id) => {
      try { return !!runtimeInstalled(runtimeRoot, id) } catch { return false }
    })
    items.push(item('runtime', 'llama.cpp 运行时', installedList.length ? 'ok' : 'warn',
      installedList.length ? installedList.join(' / ') : '没有已安装的 llama.cpp 运行时',
      installedList.length ? undefined : { suffix: 'runtime/download', body: { id: 'llamacpp-vulkan' }, label: '安装 Vulkan 运行时' }))

    // 7. 端口
    let sup = null
    try { sup = getSupervisor() } catch { sup = null }
    let supStatus = null
    try { supStatus = sup && typeof sup.status === 'function' ? sup.status() : null } catch { supStatus = null }
    const supListening = supStatus == null || supStatus.listening !== false
    let actualPort = null
    try { actualPort = sup && sup.frontURL ? Number(new URL(sup.frontURL).port) || null : null } catch { actualPort = null }
    if (sup && actualPort && supListening) {
      /**
       * 1.9.73 修 P2：**监听地址不能写死成 127.0.0.1**。
       *
       * 事故现场（现网 bindHost=192.168.1.3）：自检显示「正在监听 127.0.0.1:47300」
       * 并标 ok，而实测 `127.0.0.1:47300` 是 **ECONNREFUSED**（只绑在 LAN IP）。
       * 用户按自检提示去本机回环排查，只会得到「连不上」，很难怀疑到地址上。
       *
       * 现在取真实绑定地址：优先 frontURL 里的 hostname（服务真的 listen 在那），
       * 退回配置的 bindHost。
       */
      let host = ''
      try { host = String(new URL(sup.frontURL).hostname || '') } catch { host = '' }
      if (!host) host = String(cfg.bindHost || '127.0.0.1')
      const bound = isLoopbackHost(host)
        ? `正在监听 ${host}:${actualPort}（仅本机可访问）`
        : `正在监听 ${host}:${actualPort}（局域网可达）`
      items.push(item('port', '代理端口', 'ok', bound))
    } else {
      const want = Number(cfg.frontPort) || 0
      let free = true
      try { free = await checkPort(want, cfg.bindHost || '127.0.0.1') } catch { free = true }
      items.push(item('port', '代理端口', free ? 'ok' : 'warn',
        free ? `配置端口 ${want} 可用` : `配置端口 ${want} 被占用，启动时会改用系统分配的端口`,
        free ? undefined : { suffix: 'config', body: { patch: { frontPort: 0 } }, label: '改用自动端口' }))
    }

    // 8. 模型库
    // 1.6.0：优先复用调用方注入的模型快照（index.js 里是带 TTL 的缓存），
    // 只有在没注入时才自己 spawn `flm list` / 扫盘 —— 否则一次 health 会启动两次 flm.exe。
    let models = null
    try { models = await opts.getModels?.() } catch { models = null }
    let flmModels = []
    let ggufModels = []
    if (models && Array.isArray(models.flm) && Array.isArray(models.gguf)) {
      flmModels = models.flm
      ggufModels = models.gguf
    } else {
      try { flmModels = await listFlmInstalled({ flmExe, backend: getBackend() }) } catch { flmModels = [] }
      try {
        const backend = getBackend()
        ggufModels = backend && typeof backend.listModels === 'function' ? backend.listModels() : []
      } catch { ggufModels = [] }
    }
    const slots = Array.isArray(cfg.slots) ? cfg.slots : []
    const stale = slots.filter((s) => s && s.stale)
    const total = flmModels.length + ggufModels.length
    if (!total) {
      items.push(item('models', '模型库', 'warn', '模型库为空：去「模型」页签下载，或把 .gguf 放进 mods 目录',
        { go: 'models', label: '打开模型库' }))
    } else if (stale.length) {
      items.push(item('models', '模型库', 'warn', `已安装 ${total} 个模型；${stale.length} 个槽位的模型缺失`, { go: 'models', label: '重新选择模型' }))
    } else {
      items.push(item('models', '模型库', 'ok', `已安装 ${total} 个模型（FLM ${flmModels.length} / GGUF ${ggufModels.length}）`))
    }

    // 9. 日志
    const logFile = (() => { try { return String(getLogFile() || '') } catch { return '' } })()
    if (!logFile) {
      items.push(item('log', '日志', 'warn', '未启用日志文件（只保留内存 200 行）'))
    } else if (isFile(logFile)) {
      let size = 0
      try { size = fs.statSync(logFile).size } catch { size = 0 }
      items.push(item('log', '日志', 'ok', `${logFile} · ${Math.round(size / 1024)} KB`))
    } else {
      items.push(item('log', '日志', 'ok', `${logFile}（尚未写入，启动后自动创建）`))
    }

    // 10. 混合推理（第五框架）
    const hybridCfg = cfg.hybrid || {}
    let hstatus = null
    try { hstatus = getHybrid()?.status?.() || null } catch { hstatus = null }
    if (!hybridCfg.enabled) {
      items.push(item('hybrid', '混合推理', 'ok', '未启用（设置 → 混合推理里可开启）'))
    } else if (!hstatus) {
      items.push(item('hybrid', '混合推理', 'warn', '混合推理未就绪（模块未加载，功能自动降级为关闭）', { go: 'settings', label: '查看混合推理' }))
    } else if (!hstatus.ready) {
      items.push(item('hybrid', '混合推理', 'warn', '混合推理未就绪（需要 NPU 与 GPU 两端都可用）', { go: 'settings', label: '查看混合推理' }))
    } else {
      const engines = (hstatus.engines || []).filter((e) => e.ready).map((e) => e.id)
      items.push(item('hybrid', '混合推理', 'ok', `${hstatus.mode} · ${engines.join(' + ') || '双引擎就绪'}`))
    }

    // 11. 暴露面（审计 R-01/R-02/R-18：绑定地址 + token 强度 + 明文风险）
    let sec = null
    try { sec = getSecurity ? getSecurity() : null } catch { sec = null }
    const secExposure = sec && typeof sec === 'object' && sec.exposure && typeof sec.exposure === 'object'
      ? sec.exposure
      : (sec && typeof sec === 'object' ? sec : {})
    const sanitized = sanitizeApiToken(cfg.apiToken, { bindHost: cfg.bindHost })
    const bindHost = String(secExposure.bindHost || cfg.bindHost || '127.0.0.1').trim() || '127.0.0.1'
    const lanOpen = typeof secExposure.lanOpen === 'boolean' ? secExposure.lanOpen : !isLoopbackHost(bindHost)
    const hasToken = typeof secExposure.hasToken === 'boolean' ? secExposure.hasToken : !!sanitized.token
    const tokenWeak = typeof secExposure.tokenWeak === 'boolean' ? secExposure.tokenWeak : sanitized.weak
    const lanNoAuth = secExposure.lanNoAuth === true || cfg.lanNoAuth === true
    const tokenLen = String(cfg.apiToken || '').length
    /** 1.9.131：安全提示单独来自 securityNotices，不再混进「配置文件 · 自动修正」重复计数 */
    const notices = (Array.isArray(cfg.securityNotices) ? cfg.securityNotices : [])
      .filter((x) => typeof x === 'string' && x.trim())
    const noticeOf = (re) => notices.find((x) => re.test(x))
    if (!lanOpen) {
      if (notices.length) {
        items.push(item('security', '访问控制', 'warn', notices.join('；'),
          { go: 'settings', label: '查看设置' }))
      } else {
        items.push(item('security', '访问控制', 'ok',
          hasToken
            ? `仅监听回环 ${bindHost} · 已设置 apiToken${tokenWeak ? `（${tokenLen} 字符，本机访问不受影响）` : ''}`
            : `仅监听回环 ${bindHost} · 未设置 apiToken（仅本机可访问）`))
      }
    } else if (!hasToken && lanNoAuth) {
      // 1.2.0：用户显式选择"局域网免 token（仅推理）"——这是可接受的取舍，但必须持续可见
      items.push(item('security', '访问控制', 'warn',
        noticeOf(/免 Token/) || `${bindHost} 对局域网开放且「局域网免 Token（仅推理）」已打开：同网段任何设备都能调用模型；控制面（配置/引擎/下载）仍要求 Token 或本机访问`,
        { go: 'settings', label: '查看设置' }))
    } else if (!hasToken) {
      items.push(item('security', '访问控制', 'fail',
        noticeOf(/未设置 apiToken/) || `${bindHost} 对局域网开放但未设置有效 apiToken：局域网请求会被拒绝（fail-closed）。可设置 token，或在面板打开「局域网免 token（仅推理）」`,
        { go: 'settings', label: '设置 apiToken' }))
    } else if (tokenWeak) {
      items.push(item('security', '访问控制', 'fail',
        noticeOf(/过弱/) || `${bindHost} 对局域网开放且 apiToken 过弱（${tokenLen} 字符，应 ≥16）：请更换强 token 或改回 127.0.0.1`,
        { go: 'settings', label: '设置 apiToken' }))
    } else {
      items.push(item('security', '访问控制', 'warn',
        `${bindHost} 对局域网开放：token 经明文 HTTP 传输，建议改回 127.0.0.1 或前置 HTTPS`,
        { go: 'settings', label: '查看设置' }))
    }

    // 12. Job Object（审计 R-03/DEP-05：job=off 时"零残留"承诺失效，必须可见）
    let jobObject = typeof (sec && sec.jobObject) === 'boolean' ? sec.jobObject : null
    let jobAssigns = null
    try {
      const st = sup && typeof sup.status === 'function' ? sup.status() : null
      if (jobObject === null) jobObject = st && typeof st.jobObject === 'boolean' ? st.jobObject : null
      if (st && Number.isFinite(Number(st.jobAssigns))) jobAssigns = Number(st.jobAssigns)
    } catch { if (jobObject === null) jobObject = null }
    if (jobObject === true) {
      /**
       * 1.9.79 修：Job 建出来 ≠ 承诺兑现。
       *
       * supervisor 里 `jobAssigns` 就是「成功 assign 进 Job 的进程数」，它的注释
       * （supervisor.mjs 的 1.9.73 段）明确写着「自检（lib/probe.mjs）现在优先看
       * 这个计数」—— 但 probe 从来没读过它（全项目只有 supervisor 自己读写）。
       * koffi 调用失败 / 受限环境下 `jobObject=true` 而 `jobAssigns=0`，
       * 自检却报「已启用：DSH 退出时内核会连带终止整棵进程树」：一句无法兑现的承诺。
       */
      if (jobAssigns === 0) {
        items.push(item('job', '引擎托管（Job Object）', 'warn',
          'Job Object 已建立，但还没有推理引擎成功加入（jobAssigns=0）：此时的「零残留」承诺尚未兑现，加载一个模型后再看这项'))
      } else {
        items.push(item('job', '引擎托管（Job Object）', 'ok', '已启用：DSH 退出/被杀时内核会连带终止整棵推理引擎进程树'))
      }
    } else if (jobObject === false) {
      items.push(item('job', '引擎托管（Job Object）', 'fail',
        '未启用（koffi 解析失败或宿主不支持）：DSH 异常退出时可能留下孤儿推理进程，持续占用显存/NPU'))
    } else {
      items.push(item('job', '引擎托管（Job Object）', 'warn', '状态未知（代理尚未启动或未接入探测钩子）'))
    }

    // 13. 面板路由（审计 DEP-06：面板挂在宿主 webServer 上，挂载失败只能走 /npu/*）
    let panelMounted = null
    try { panelMounted = getPanelMounted ? getPanelMounted() : null } catch { panelMounted = null }
    if (panelMounted === null && sec && typeof sec.panelMounted === 'boolean') panelMounted = sec.panelMounted
    if (panelMounted === true) {
      items.push(item('panel', '面板路由', 'ok', '已挂载：DSH webServer 上的 /plugins/dsh-npu/panel 可用'))
    } else if (panelMounted === false) {
      items.push(item('panel', '面板路由', 'fail',
        '未挂载（webServer 注入或路由注册失败）：只能使用 /npu/* 兼容端点，面板不可用'))
    } else {
      items.push(item('panel', '面板路由', 'warn', '无法确认挂载状态（未提供面板探测钩子）'))
    }

    return {
      items,
      generatedAt: new Date(now()).toISOString(),
      ok: items.every((x) => x.state !== 'fail'),
    }
  }

  async function health(opts2 = {}) {
    const force = !!(opts2 && (opts2.force || opts2.refresh))
    const t = now()
    if (!force && cache && t - cache.at < cacheMs) return cache.value
    const gen = generation
    const seq = ++buildSeq
    const value = await build()
    // 第六轮 R6-RT-03：invalidate 后旧 build 晚到不得覆盖新缓存；也不允许更早发起的 build 覆盖较新结果
    if (gen === generation && seq > appliedSeq) {
      appliedSeq = seq
      cache = { at: t, value }
    }
    return value
  }

  return {
    health,
    invalidate,
    healthIds: () => HEALTH_IDS.slice(),
    cachedAt: () => (cache ? cache.at : 0),
  }
}

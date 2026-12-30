/**
 * NPU 模型的按需进程管理 + 本地代理
 *
 * 目标（对应「洁癖」需求）：
 *   1. 平时一个子进程都不存在，第一次请求才 spawn；
 *   2. 空闲 N 秒自动退出，NPU 归还；
 *   3. 所有子进程挂在 Windows Job Object 上，DSH 崩了/被 taskkill 也会被内核连带杀死，不留孤儿；
 *   4. 对外只暴露一个稳定端口，模型切换、按需启停对调用方透明。
 *
 * 用法：
 *   const sup = new NpuSupervisor({ exePath:'flm', slots:[...], frontPort:52630 })
 *   await sup.start()            // 只起代理，不起模型
 *   // 之后任何客户端打 http://127.0.0.1:52630/v1/... 即可，按 body.model 路由
 *
 * 审计修复（见 D:\工作区\_npu-audit\fix-design.md §3）：
 *   - R-01 / PA-02：CORS 只回显白名单 origin，Host 严格校验，控制面本机来源在 LAN 模式也要求 token；
 *   - R-08 / R-09：_probe(port, expectModel) 校验响应者身份（模型 id），避免端口被别的进程占用时误判 ready；
 *   - HC-08：start() 首行 disposed 守卫、error 监听先于 listen、EADDRINUSE 重试 0 端口、dispose() 幂等；
 *   - R-17：请求体超限先回 413 JSON 再断开；
 *   - R-15：为 hybrid 预留 tryHybrid 钩子与 beginBusy()/endBusy() 全局 busy。
 */

import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { readGgufArchitecture, readGgufLimits, readGgufTensorBreakdown, explainLoadFailure } from './gguf-meta.mjs'
import { planMoeOffload, planDenseOffload } from './moe-plan.mjs'
import { applyKvDefaults } from './startup-args.mjs'
import { presetToArgs, filterPresetForSlot } from './slot-params.mjs'
import { DEFAULT_MODELS_MAX } from './router-agent.mjs'
// 1.9.76：任务分类（「这个模型到底能干什么」），/v1/models 与面板共用同一判断
import { capabilitiesOfSlot, collectTasks, openAICapabilities } from './model-tasks.mjs'

const require = createRequire(import.meta.url)

/* ------------------------------------------------------------ Job Object */

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_TERMINATE = 0x0001

/**
 * 找 koffi：插件装在 profile 里时，profile 的 node_modules 没有它，
 * 但 DSH 安装目录的 app.asar.unpacked 里带着（原生模块必须解包）。
 */
function koffiCandidates(explicit) {
  const out = []
  if (explicit) out.push(explicit)
  out.push('koffi')
  const exeDir = process.execPath ? path.dirname(process.execPath) : ''
  const res = process.resourcesPath || (exeDir ? path.join(exeDir, 'resources') : '')
  if (res) {
    out.push(path.join(res, 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    out.push(path.join(res, 'app.asar.unpacked', 'node_modules', 'koffi'))
  }
  if (exeDir) {
    out.push(path.join(exeDir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
  }
  return [...new Set(out)]
}

/**
 * 建一个 kill-on-close 的 Job。返回 { assign(pid), close() }；拿不到 koffi 时返回 null。
 */
export function createKillJob(koffiPath, log) {
  let koffi
  let used = null
  for (const p of koffiCandidates(koffiPath)) {
    try { koffi = require(p); used = p; break } catch { /* 继续试 */ }
  }
  if (!koffi) {
    if (log) log('koffi 不可用：Job Object 关闭，DSH 异常退出时可能留孤儿进程')
    return null
  }
  if (log) log(`koffi <- ${used}`)

  try {
    const k32 = koffi.load('kernel32.dll')
    const CreateJobObjectW = k32.func('void * CreateJobObjectW(void *lpJobAttributes, const char16_t *lpName)')
    const SetInformationJobObject = k32.func('bool SetInformationJobObject(void *hJob, int infoClass, void *info, uint32 len)')
    const AssignProcessToJobObject = k32.func('bool AssignProcessToJobObject(void *hJob, void *hProcess)')
    const OpenProcess = k32.func('void * OpenProcess(uint32 access, bool inherit, uint32 pid)')
    const CloseHandle = k32.func('bool CloseHandle(void *h)')

    const job = CreateJobObjectW(null, null)
    if (!job) return null

    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION 在 x64 上是 144 字节，LimitFlags 位于偏移 16
    const info = Buffer.alloc(144)
    info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16)
    if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, info.length)) {
      CloseHandle(job)
      return null
    }

    return {
      assign(pid) {
        const h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
        if (!h) return false
        const ok = AssignProcessToJobObject(job, h)
        CloseHandle(h)
        return !!ok
      },
      close() { try { CloseHandle(job) } catch { /* 进程已在退出 */ } }
    }
  } catch {
    return null
  }
}

/* ---------------------------------------------------------------- 工具 */


/** 从 `llama.cpp b11871` / `b11871` / `11871` 里取构建号；取不到返回 0 */
export function parseLlamaBuild(text) {
  const m = /b(\d{4,6})/i.exec(String(text || ''))
  if (m) return Number(m[1])
  const d = /^\s*(\d{4,6})\s*$/.exec(String(text || ''))
  return d ? Number(d[1]) : 0
}

/**
 * 取当前 llama.cpp 构建号（1.9.42）。
 *
 * 优先级：
 *   1. `opts.llamaBuild` —— 调用方拿到真实值时直接传，最准；
 *   2. `opts.llamaBuildFn(backend)` —— 允许传函数（升级运行时后无需重启就能取到新值）；
 *   3. 都没有 → 0，表示「不知道」。
 *
 * 区分「不知道」和「很旧」很重要：版本表不完整，把 0 当成「太旧」
 * 会给出错误的升级建议。`explainLoadFailure` 对 0 走更谨慎的措辞。
 *
 * 1.9.44 修 R-1：**必须把 backend 传下去**。
 *   旧实现不传参，`llamaBuildFn()` 内部只能扫全部 runtime 目录取最大值，
 *   于是 CUDA 槽位（实际 b11871）会拿到 Vulkan 的 b12110，
 *   报错里反过来说「版本够新，不是版本问题」。
 *
 * @param {object} opts
 * @param {string} [backend] 当前槽位的后端 id（llamacpp-cuda / llamacpp-vulkan / ...）
 */
function resolveLlamaBuild(opts, backend) {
  const o = opts || {}
  const direct = Number(o.llamaBuild)
  if (Number.isFinite(direct) && direct > 0) return direct
  if (typeof o.llamaBuildFn === 'function') {
    try {
      const v = Number(o.llamaBuildFn(backend))
      if (Number.isFinite(v) && v > 0) return v
    } catch { /* ignore */ }
  }
  return 0
}

/**
 * 改写 JSON 错误体里的 message 字段（1.9.42）。
 *
 * 只处理这些已知形态（llama.cpp / OpenAI 兼容）：
 *   - `{ "error": { "message": "..." } }`
 *   - `{ "error": "..." }`
 *   - `{ "message": "..." }`
 *
 * 其它任何情况返回空串，调用方保持原样透传。**绝不**对非 JSON 文本
 * 做字符串替换——那会把纯文本错误改成非法 JSON，或把 SSE 事件弄坏。
 *
 * @param {string} rawText 原始响应体
 * @param {string} newMessage 要写入的新 message
 * @returns {string} 改写后的 JSON 文本；无法改写返回空串
 */
export function rewriteJsonErrorMessage(rawText, newMessage) {
  const text = String(rawText || '').trim()
  if (!text || (text[0] !== '{' && text[0] !== '[')) return ''
  let parsed
  try { parsed = JSON.parse(text) } catch { return '' }
  if (!parsed || typeof parsed !== 'object') return ''

  let touched = false
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof item.message === 'string') {
        item.message = newMessage
        touched = true
      }
    }
  } else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
    parsed.error.message = newMessage
    touched = true
  } else if (typeof parsed.error === 'string') {
    parsed.error = newMessage
    touched = true
  } else if (typeof parsed.message === 'string') {
    parsed.message = newMessage
    touched = true
  }
  if (!touched) return ''
  try { return JSON.stringify(parsed) } catch { return '' }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const statusError = (status, message) => Object.assign(new Error(message), { status })

/**
 * 从上游错误响应体里抽一句人能看懂的话（1.9.30）。
 *
 * llama.cpp / OpenAI 兼容服务的错误形状不止一种：
 *   - `{"error":{"message":"model name=vision failed to load",...}}`（最常见）
 *   - `{"error":"..."}` / `{"message":"..."}`
 *   - 纯文本（`--embeddings` 未开时 router 直接回 501 + 一行文本）
 * 解析失败就原样截断，绝不因为解析把错误信息丢掉。
 */
function upstreamErrorMessage(text, fallback = '') {
  const raw = String(text == null ? '' : text).trim()
  const fb = String(fallback == null ? '' : fallback).trim()
  if (!raw) return fb || 'upstream error'
  try {
    const j = JSON.parse(raw)
    const err = j && j.error
    const msg = (err && typeof err === 'object' ? (err.message || err.msg) : err) ||
      (j && (j.message || j.msg))
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 500)
  } catch { /* 非 JSON：当作纯文本 */ }
  return raw.slice(0, 500)
}
const inferencePaths = new Set(['/v1/chat/completions', '/v1/completions', '/v1/embeddings'])

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]))
  }
  return value
}

/**
 * 1.9.79：`preset` 与 `mmproj` 必须进启动签名。
 *
 * 事故现场：llamacpp 槽位已经就绪后，用户在面板把 contextWindow / n-gpu-layers /
 * flash-attn 改掉并保存 —— `refreshRouterPreset()` 只把新 INI 写回磁盘，
 * `ensure()` 却因为 `s.ready` 直接短路返回，唯一比较 INI 签名的 `_ensureRouter()`
 * 根本执行不到。结果：面板说保存成功，请求照旧用旧参数跑，直到空闲回收 / 重启 DSH。
 * `mmproj` 同理（换投影文件也要重启进程才生效）。
 */
const launchFields = ['model', 'backend', 'args', 'extraArgs', 'contextWindow', 'embed', 'serveModel', 'exePath', 'env', 'cwd', 'reusePort', 'alias', 'preset', 'mmproj', 'mtp', 'disableMtp', 'disableMmproj', 'cpuOnly', 'tablePlacement']
const launchSignature = (s) => JSON.stringify(stableValue(Object.fromEntries(launchFields.map((key) => [key, s[key]]))))

function newSlot(s) {
  return {
    // 1.9.70：keepLoaded 显式归一化。**不要加进 launchFields**（见上面那行）：
    // 它不是启动参数，进了签名会让「点常驻」被判定为配置变更 → _kill + 重新加载。
    ...s, idleSec: s.idleSec ?? 60, keepLoaded: s.keepLoaded === true, enabled: s.enabled !== false,
    proc: null, port: 0, ready: false, starting: null, external: false,
    // 1.9.78：Strata 这类「没有前台进程、由外部管理器托管」的后端。
    // external 语义在 1.9.20 就有（接管已有进程，不归我们管）；
    // externalOwned 多一层含义：**这个服务是本插件通过 externalService 拉起来的**，
    // 所以停止/回收时必须真的去停它（调 Strata 自己的 stop），不能像接管进程那样装看不见。
    externalOwned: false,
    // 1.9.79：外部服务正在启动中（strata launch 可能跑几分钟~几小时）。
    // _kill 期间要靠它判断「要不要也去停那个还没返回的服务」。
    externalStarting: false,
    busy: 0, lastUsed: 0, starts: 0, generation: 0,
    // 1.9.135: in-flight request phase tracking (prefill / decode) for sidebar status
    activity: new Set(),
    // 1.8.0 多显卡核验：llama.cpp 的 stderr 有界尾巴 + 惰性解析缓存（不额外起进程）
    outputTail: '', deviceTailVer: 0, deviceCache: null, deviceCacheVer: -1,
    // 1.9.30：最近一次上游请求失败 { status, message, at }；成功时清 null。
    // 面板据此如实标出「加载失败的模型」，而不是让用户点了才发现 500。
    lastError: null,
    launchSignature: launchSignature(s), definitionKeys: Object.keys(s)
  }
}

/* --------------------------------------------------------- 来源策略工具 */

/** Host 头 / origin 里的 hostname：去方括号、去端口、小写、去尾点 */
function stripBrackets(hostname) {
  const s = String(hostname || '')
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s
}

function hostnameOf(authority) {
  const raw = String(authority || '').trim()
  if (!raw) return ''
  try {
    // URL 能正确处理 [::1]:port / 127.0.0.1:port；裸 IPv6（无方括号）会抛，走下面的兜底
    return stripBrackets(new URL(`http://${raw}`).hostname).toLowerCase().replace(/\.$/, '')
  } catch {
    return stripBrackets(raw).toLowerCase().replace(/\.$/, '')
  }
}

/** 把 Origin 头规范化成 `URL.origin`（小写、去默认端口）；非法 / "null" 返回 '' */
function normalizeOrigin(value) {
  const raw = String(value || '').trim()
  if (!raw || raw === 'null') return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch {
    return ''
  }
}

/** 浏览器扩展页的 Origin：chrome-extension://<id>（Edge 同）、moz-extension://<uuid>、safari-web-extension:// */
function isExtensionOrigin(value) {
  const raw = String(value || '').trim()
  return /^(?:chrome|moz|safari-web)-extension:\/\/[^/]+$/i.test(raw)
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '')
  if (!h) return false
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  if (h === '::ffff:127.0.0.1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

/**
 * 槽位对外可用的 model id（1.6.4）。
 * llama.cpp / GGUF 槽位的 `model` 是文件绝对路径，客户端却通常只填短名，所以这里
 * 额外给出"文件名"与"去扩展名的文件名"。顺序即 /v1/models 的展示顺序：短名优先。
 * `includeName` 只用于匹配（`name` 是面板里的展示名，不对外 advertise）。
 */
function modelIdsOf(slot, { includeName = false } = {}) {
  const out = []
  const add = (value) => {
    const s = String(value == null ? '' : value).trim()
    if (!s) return
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s)
  }
  const full = String(slot.model || '')
  if (full.includes('/') || full.includes('\\')) {
    const base = path.basename(full)
    const ext = path.extname(base)
    if (ext) add(base.slice(0, -ext.length))
    add(base)
  }
  add(full)
  add(slot.alias)
  for (const a of slot.alsoServes || []) add(a)
  if (includeName) add(slot.name)
  return out
}

const isControlPlanePath = (pathname) => pathname === '/npu' || String(pathname || '').startsWith('/npu/')

/** 1.9.12：这个 id 看起来是本机文件路径吗（/v1/models 不该暴露绝对路径） */
function looksLikePath(s) {
  return /[\\/]/.test(String(s || '')) || /^[a-zA-Z]:/.test(String(s || ''))
}

/** 1.9.12：两个 id 是否指同一个模型（按去后缀文件名比较，忽略大小写） */
function sameModelIdentity(a, b) {
  const leaf = (x) => String(x || '').split(/[\\/]/).pop().replace(/\.gguf$/i, '').toLowerCase()
  return leaf(a) === leaf(b)
}

/* ------------------------------------------------------------- 主体 */

const FORBIDDEN_SLOT_ENV = new Set(['llama_arg_host', 'llama_arg_port', 'ld_preload', 'node_options'])

function sanitizeSlotEnv(rawEnv) {
  if (!rawEnv || typeof rawEnv !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(rawEnv)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (FORBIDDEN_SLOT_ENV.has(String(k).toLowerCase())) continue
    if (v !== undefined) out[k] = v
  }
  return out
}

export class NpuSupervisor {
  /**
   * @param {{
   *   exePath: string,
   *   slots: Array<{id:string, model:string, args?:string[], embed?:boolean, idleSec?:number}>,
   *   frontPort?: number,
   *   readyTimeoutSec?: number,
   *   koffiPath?: string,
   *   bindHost?: string,
   *   apiToken?: string,
   *   allowedOrigins?: () => string[],        // 绝对 origin 白名单（CORS 只回显这些）
   *   strictHost?: boolean,                    // Host 严格校验；默认 = bindHost 非 loopback
   *   controlPlaneLocalToken?: boolean,        // LAN 模式下 /npu/* 的本机来源也要求 Bearer（默认 true）
   *   tryHybrid?: (req,res,body)=>Promise<boolean>, // /v1/*（除 /v1/models）槽位路由前一票接管机会
   *   probeModelCheck?: boolean,               // _spawn 就绪探测是否校验模型 id（默认 true）
   *   maxBodyBytes?: number,                   // 请求体上限，默认 32MB
   *   log?: (msg:string, extra?:any)=>void
   * }} opts
   */
  constructor(opts) {
    this.opts = { readyTimeoutSec: 120, frontPort: 0, bindHost: '127.0.0.1', apiToken: '', log: () => {}, ...opts }
    this.slots = new Map()
    for (const s of opts.slots || []) {
      this.slots.set(s.id, newSlot(s))
    }
    this.job = null
    /** 1.9.73：成功 assign 进 Job 的进程数（自检用它判断「承诺是否兑现过」） */
    this.jobAssigns = 0
    /** 主监听（legacy 视角：`frontURL` / `securityInfo` 仍然只读它） */
    this.server = null
    /**
     * 1.9.77 修 G0：**全部监听（双栈）**。
     *
     * 事故背景：绑 LAN IP 时只开 `<LAN>:port` 一条监听，于是 `127.0.0.1:port`
     * **积极拒绝**。同机插件只能写死局域网 IP，拔网线 / 换网段 / 开热点时，
     * 本机自用也一起断——这不是理论风险，是实测过的事实。
     *
     * 现在绑 LAN IP 时额外在 127.0.0.1 开一条**同端口、同 handler**的监听。
     * 两条各自独立（实测：同端口分别 listen 到 LAN IP 与 loopback 都成功，
     * 不需要 reusePort；reusePort 会变成负载均衡，那就不是双栈了）。
     *
     * `this.server` 继续指向其中一条（主监听 = `_bindAddrs()[0]`），
     * 其余引用方不必改；但**生命周期必须按数组整体处理**——
     * start / rebind / _cleanupServer / dispose 任何一处漏掉副监听，
     * 都会留下半开状态或端口泄漏。
     */
    this.servers = []
    this.sweeper = null
    this.disposed = false
    // 审计 R-15：全局 busy 计数；>0 时 _sweepIdle 跳过回收（hybrid 长请求期间不把引擎收掉）
    this.busyGlobal = 0
    this.switching = false
    this.paused = false
    this._exclusiveContext = new AsyncLocalStorage()
    this._disposePromise = null
    this._listening = false
    this._port = 0
    this._namesCache = null
    this._namesAt = 0
    this._requests = new WeakMap()
    /**
     * 1.9.20：llama.cpp 的 router 模式。
     *
     * 用户指出「llama 可以同时加载多个模型」，实测确认 llama.cpp 有 router 模式
     * （`--models-preset` + `--models-max` + LRU 卸载）。用户要求彻底改成它。
     *
     * 架构：**所有 llamacpp* 槽位共享同一个 router 进程与端口**，
     * 槽位之间不再各起一个 llama-server。这样：
     *   - 显存由 router 统一调度（超了 LRU 卸载，而不是多个进程互相挤爆）
     *   - 模型按请求加载，切换不用重启进程
     *
     * 为什么不是每个 llama 槽位一个 router：那就退回多进程了，router 没意义。
     * 为什么 flm/OGA 不进来：FastFlowLM 只支持 `serve <model_tag>` 一次一个模型
     * （已核 `flm --help`），没有目录/预设模式，物理上没有这个能力。
     *
     * `_router` 的结构：
     *   { key, port, proc, ready, starting, generation, args, presetFile, slots:Set<string> }
     */
    this._routers = new Map()
  }

  /** 1.9.77：实际端口（活着的监听 > 记录的最后端口 > 配置值），dispose 后仍能报最后端口便于排查 */
  _actualPort() {
    let port = this.opts.frontPort || 0
    if (this.server && this.server.listening) {
      try { port = this.server.address().port } catch { /* ignore */ }
    } else if (this._port) {
      port = this._port
    }
    return Number(port) || 0
  }

  /**
   * 1.9.77 修 G0：**实际要监听的主机组合**。
   *
   * - 只绑 loopback → 一条；
   * - 绑具体 LAN IP → [LAN IP, 127.0.0.1] 两条（双栈）；
   * - 绑 0.0.0.0 / :: → 一条，因为它本身已经覆盖 loopback。
   *
   * 为什么不用 0.0.0.0 来代替双栈：绑 0.0.0.0 会让「局域网开放」这件事
   * 变得不可关闭（局域网地址一定可达），而用户关掉「局域网访问」时
   * 我们要的是**真的不可达**，不是「仍然可达只是别名不同」。
   */
  _bindAddrs() {
    const primary = String(this.opts.bindHost || '127.0.0.1')
    const bare = stripBrackets(primary)
    if (!isLoopbackHost(bare) && bare !== '0.0.0.0' && bare !== '::') {
      return [bare, '127.0.0.1']
    }
    return [bare]
  }

  /**
   * 1.9.77 修 G0：双栈后对外报的两套地址。
   *
   * `loopback` 给同机插件用（断网、换网段、开热点都不受影响），
   * `lan` 给别的机器用。只绑 loopback 时两者相同。
   * `frontURL` 的旧语义保持不变（跟随 `bindHost`），不动它以免打断既有调用方。
   */
  get frontURLs() {
    const port = this._actualPort()
    const bare = stripBrackets(String(this.opts.bindHost || '127.0.0.1'))
    const loopback = bare === '::1'
      ? `http://[::1]:${port}/v1`
      : `http://127.0.0.1:${port}/v1`
    const lanAnte = bare === '0.0.0.0' || bare === '::' ? '' : bare
    const lan = (lanAnte && !isLoopbackHost(lanAnte))
      ? `http://${lanAnte.includes(':') ? `[${lanAnte}]` : lanAnte}:${port}/v1`
      : loopback
    return { loopback, lan, port }
  }

  get frontURL() {
    let port = this._actualPort()
    const bind = String(this.opts.bindHost || '127.0.0.1')
    const bare = stripBrackets(bind)
    const host = (bare === '0.0.0.0' || bare === '::') ? '127.0.0.1' : bare
    const authority = host.includes(':') ? `[${host}]` : host
    return `http://${authority}:${port}/v1`
  }

  /* ------------------------------------------------ 生命周期（HC-08） */

  async start() {
    // 审计 HC-08：disposed 之后不得再 listen，否则插件卸载后端口会重新被占住
    if (this.disposed) throw new Error('supervisor disposed')
    if (this.server && this._listening) return this.frontURL
    if (this._startPromise) return this._startPromise
    this._startPromise = (async () => {
      this.job = createKillJob(this.opts.koffiPath, this.opts.log)

      // 端口被占时不再失败：退回到系统分配的端口继续服务（DSH 自己的 GUI 端口是随机的，
      // 完全可能正好压在配置的端口上）。
      try {
        try {
          await this._bringUp(this.opts.frontPort || 0)
        } catch (e) {
          if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES') && this.opts.frontPort) {
            this.opts.log(`端口 ${this.opts.frontPort} 被占用或被系统保留（${e.code}），改用系统分配的端口`)
            await this._bringUp(0) // 只重试一次
          } else {
            throw new Error(e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')
              ? `端口 ${this.opts.frontPort} 已被占用或被系统保留`
              : String((e && e.message) || e))
          }
        }
        if (this.disposed) throw new Error('supervisor disposed')
        this._listening = true
        this._port = this._actualPort() || (this.opts.frontPort || 0)
        this.sweeper = setInterval(() => {
          try { this._sweepIdle() } catch (e) { this.opts.log(`空闲回收失败：${(e && e.message) || e}`) }
          /**
           * 1.9.104：router 真实加载状态探测（内部 2 秒节流 + 去重）。
           * 失败只影响状态显示，不能影响空闲回收。
           */
          try { this._probeRouters() } catch { /* 探测失败不影响其它清理 */ }
        }, 1000)
        this.sweeper.unref?.()
        this.opts.log(`front ${this.frontURL}  job=${this.job ? 'on' : 'off'}` + this._listenerNote())
        return this.frontURL
      } catch (e) {
        // 启动失败不留半开状态：server / job 都收干净
        this._listening = false
        this._cleanupServer()
        if (this.job) { try { this.job.close() } catch { /* ignore */ } this.job = null }
        throw e
      }
    })().finally(() => { this._startPromise = null })
    return this._startPromise
  }

  /** 日志用：双栈时补一句实际监听了几条 */
  _listenerNote() {
    const addrs = this.servers.map((s) => {
      try { return String(s.address().address) } catch { return '?' }
    })
    return addrs.length > 1 ? `  监听=${addrs.join('+')}` : ''
}

  /** 创建一个带兜底 try/catch 与运行期 error 监听的 HTTP server（start / rebind 共用） */
  _createServer() {
    const server = http.createServer((req, res) => {
      // 兜底：_route 里任何未捕获的同步异常都不能变成 unhandledRejection 打死宿主
      try {
        this._route(req, res)
      } catch (e) {
        try { res.writeHead(500, { 'content-type': 'application/json' }) } catch { /* 已发头 */ }
        try { res.end(JSON.stringify({ error: { message: String(e && e.message) } })) } catch { /* ignore */ }
      }
    })
    // 关键：'error' 监听必须先于 listen 挂上。否则 EADDRINUSE 会变成未捕获事件，
    // 直接把 DSH 主进程带走（实测过一次，代价是整台 host 退出）。
    server.on('error', (e) => {
      if (this._listening) {
        try { this.opts.log(`代理端口错误：${e && e.message}`) } catch { /* ignore */ }
      }
    })
    return server
  }

  /**
   * 1.1.0：局域网开关/端口变化后**即时重绑**，不再要求用户重启 DSH。
   * 先关旧监听再按新 host/port 重建；失败回滚到旧监听并抛错（调用方只记日志）。
   *
   * 1.9.77 修 G0：重绑后的主机组合可能是**多条**（LAN + loopback），
   * 因此「关旧 → 建新」必须整体按列表处理：漏关一条就端口泄漏，
   * 漏建一条就退回「断网即失联」的老毛病。
   * @param {{bindHost?: string, frontPort?: number}} next
   * @returns {Promise<string>} 新的 frontURL
   */
  async rebind(next = {}) {
    /**
     * 第三轮 runtime：多次 rebind 并发（例如面板连续保存两次监听设置）必须串行。
     * 旧实现两个调用同时执行 `_closeAllListeners()` 再交错 `_bringUp()`：后一个拿到被前一个
     * 关门后的半成品状态，最终配置是后一次请求的端口，实际监听却停在前一次（或相反），
     * 而两次 Promise 都 fulfilled —— 调用方以为都成功了，还能返回过期 URL。
     */
    const run = () => this._rebindNow(next)
    const prev = this._rebindChain || Promise.resolve()
    const p = prev.catch(() => {}).then(run)
    this._rebindChain = p.catch(() => {})
    return p
  }

  async _rebindNow(next = {}) {
    if (this.disposed) throw new Error('supervisor disposed')
    if (this._startPromise) {
      try { await this._startPromise } catch { /* ignore */ }
      if (this.disposed) throw this._disposedError()
    }
    const bindHost = next.bindHost != null ? String(next.bindHost) : this.opts.bindHost
    const frontPort = next.frontPort != null ? Number(next.frontPort) : this.opts.frontPort
    if (!this.server) {
      this.opts.bindHost = bindHost
      this.opts.frontPort = frontPort
      return this.frontURL
    }
    if (String(bindHost) === String(this.opts.bindHost) && Number(frontPort) === Number(this.opts.frontPort) && this._listening) {
      return this.frontURL
    }
    const prev = {
      bindHost: this.opts.bindHost,
      // 用"实际监听端口"而不是配置里的 0，否则回滚会随机换端口
      frontPort: (this._listening && this._port) ? Number(this._port) : (Number(this.opts.frontPort) || 0)
    }
    // 1.9.77 修 G0：旧监听可能是**一组**（双栈），整体关掉再重建，
    // 只关 this.server 会漏掉副监听，端口泄漏到下一次 rebind 才暴露。
    await this._closeAllListeners()
    // 第四轮 R4-SUP-01：关闭旧监听的 await 窗口里可能已经被 dispose()。dispose 此时取到的
    // servers 已是空数组、立刻 resolve；若这里继续 _bringUp 就会在 dispose 完成后重建监听。
    if (this.disposed) throw this._disposedError()

    const apply = async (host, port) => {
      if (this.disposed) throw this._disposedError()
      this.opts.bindHost = host
      this.opts.frontPort = port
      try {
        await this._bringUp(port || 0)
      } catch (e) {
        if (this.disposed) throw this._disposedError()
        if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES') && port) {
          this.opts.log(`端口 ${port} 被占用或被系统保留（${e.code}），改用系统分配的端口`)
          await this._bringUp(0)
        } else throw e
      }
      // _bringUp 的 await 期间也可能被 dispose：绝不能把新监听写进状态后返回成功
      if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
      this._listening = true
      this._port = this._actualPort() || (port || 0)
      return this.frontURL
    }

    try {
      const url = await apply(bindHost, frontPort)
      if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
      this.opts.log(`代理已重绑 ${url}（bind=${this.opts.bindHost}，无需重启）`)
      return url
    } catch (e) {
      // 回滚旧监听，避免"切局域网失败后本机也用不了"
      try { await this._closeAllListeners() } catch { /* ignore */ }
      // 已 dispose：不能回滚重建监听；直接把 disposed 错误交给调用方
      if (this.disposed || (e && e.code === 'SUPERVISOR_DISPOSED')) throw e
      try {
        await apply(prev.bindHost, prev.frontPort)
        this.opts.log(`重绑 ${bindHost}:${frontPort} 失败，已回滚 ${this.frontURL}：${(e && e.message) || e}`)
      } catch (e2) {
        this.opts.log(`重绑失败且回滚也失败：${(e && e.message) || e} / ${(e2 && e2.message) || e2}`)
      }
      throw new Error(`重绑 ${bindHost}:${frontPort} 失败：${(e && e.message) || e}`)
    }
  }

  /** 本机来源判定：loopback，或源地址属于本机任意网卡（绑 LAN IP 后本机回连的形态） */
  _isLocalRemote(remote) {
    const raw = stripBrackets(String(remote || '')).toLowerCase().replace(/^::ffff:/, '')
    if (!raw) return false
    if (raw === '::1' || /^127\./.test(raw)) return true
    try {
      const nets = os.networkInterfaces()
      for (const list of Object.values(nets || {})) {
        for (const ni of list || []) {
          const addr = stripBrackets(String(ni.address || '')).toLowerCase().replace(/^::ffff:/, '')
          if (addr && addr === raw) return true
        }
      }
    } catch { /* ignore */ }
    return false
  }

  /**
   * 鉴权决策（纯函数，便于单测）：
   *   'ok' | 'token'（要求 Bearer 且已给对） | 'deny-token'（要求 Bearer 但没给/给错） | 'deny-no-token'
   * 1.2.0：allowLanNoToken 显式打开时，局域网来源可无 token 访问推理接口 /v1/*；
   *        控制面 /npu/*、/plugins-* 等仍然必须 token（或本机来源）。
   */
  _authMode({ pathname, isLocal, got, token } = {}) {
    const path = String(pathname || '/')
    const tok = String(token || '')
    const supplied = String(got || '')
    const lanOpen = this._lanOpen()
    // 1.6.2：`/v1`（不带尾斜杠）也算推理面。之前只认 `/^\/v1\//`，于是在另一台电脑上
    // 直接打开 http://<lan-ip>:<port>/v1 探活会被判成控制面 → 403，
    // 提示「没设置 apiToken…或显式打开局域网免 token」，可那个开关明明已经打开。
    const inference = /^\/v1(?:\/(?:models|chat\/completions|completions|embeddings|audio\/(?:speech|transcriptions)|images\/generations|videos\/(?:generations|jobs(?:\/[^/]+)?))?)?\/?$/.test(path)
    const controlPlane = isControlPlanePath(path)

    if (isLocal) {
      // 本机来源：推理免 token；LAN 模式下控制面仍要求 token（防本机浏览器页面 CSRF）
      if (tok && lanOpen && this.opts.controlPlaneLocalToken !== false && controlPlane) {
        return supplied === tok ? 'ok' : 'deny-token'
      }
      return 'ok'
    }
    // 非本机（真正的局域网来源）
    if (tok) return supplied === tok ? 'ok' : 'deny-token'
    // 没有 token：只有显式"局域网免 token（仅推理）"才放行推理接口
    if (this.opts.allowLanNoToken === true && inference) return 'ok'
    return 'deny-no-token'
  }

  /** 一次性 listen 指定 server，失败即 reject（不和运行期 error 监听抢事件） */
  _listenOn(server, port, addr) {
    return new Promise((resolve, reject) => {
      if (!server) { reject(new Error('server not created')); return }
      if (this.disposed) { reject(this._disposedError()); return }
      let settled = false
      const cleanup = () => {
        if (cancel) { try { this._listenCancels.delete(cancel) } catch { /* ignore */ } }
        try { server.off('error', onError) } catch { /* ignore */ }
        try { server.off('listening', onListening) } catch { /* ignore */ }
      }
      const finish = (err) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err); else resolve()
      }
      const onError = (e) => { finish(e) }
      const onListening = () => {
        // 第四轮 R4-SUP-01/04：listen 与 dispose 同时完成时，关掉刚建立的监听并拒绝
        if (this.disposed) {
          try { server.close(() => {}) } catch { /* ignore */ }
          try { server.closeAllConnections?.() } catch { /* ignore */ }
          finish(this._disposedError())
          return
        }
        finish(null)
      }
      /** dispose() 时主动取消仍在等待 listening/error 的 listen：两个事件都可能永远不来 */
      const cancel = (err) => {
        if (settled) return
        try { server.close(() => {}) } catch { /* ignore */ }
        try { server.closeAllConnections?.() } catch { /* ignore */ }
        finish(err || this._disposedError())
      }
      if (!this._listenCancels) this._listenCancels = new Set()
      this._listenCancels.add(cancel)
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(port, addr)
      } catch (e) {
        finish(e)
      }
    })
  }

  /** dispose 期间被取消的监听/启动使用的错误（code 便于调用方识别，不当作端口占用） */
  _disposedError() {
    const e = new Error('supervisor disposed')
    e.code = 'SUPERVISOR_DISPOSED'
    return e
  }

  /** 主监听的 listen（保留旧签名：单测与既有调用方按这个方法名来） */
  _listen(port) {
    const primary = this.servers[0] || null
    return this._listenOn(primary, port, this.opts.bindHost || '127.0.0.1')
  }

  /**
   * 1.9.77 修 G0：**按 `_bindAddrs()` 把全部监听拉起来**。
   *
   * - 主地址失败 → 整体失败（调用方决定换端口重试还是报错）；
   * - loopback 副监听失败 → 只记日志、副本降级，**不影响主监听**。
   *   理由：副监听的作用是「本机自用不受断网影响」，它挂了不该把整个代理判死。
   * - 返回 { port, addrs }，port 必须是**两条监听共用的那个**，
   *   否则同机插件拿到的地址与局域网地址会对不上（port=0 时尤其危险）。
   */
  async _bringUp(port) {
    if (this.disposed) throw this._disposedError()
    const addrs = this._bindAddrs()
    const primaryAddr = addrs[0]
    const primary = this._createServer()
    this.servers = [primary]
    this.server = primary
    await this._listenOn(primary, port, primaryAddr)
    if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
    let actual = 0
    try { actual = primary.address().port } catch { actual = Number(port) || 0 }
    for (const addr of addrs.slice(1)) {
      if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
      const server = this._createServer()
      /**
       * 1.9.77：**先入表再 listen**。
       * 否则 listen 期间（await 之前同步抛错除外）若被 dispose/rebind 打断，
       * 这条 server 不在表里就永远不会被关掉，留下一个没人认领的监听。
       */
      this.servers.push(server)
      try {
        await this._listenOn(server, actual, addr)
      } catch (e) {
        if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
        // 起不来就把这条从表里摘掉，别让它混在「已监听」列表里
        const idx = this.servers.indexOf(server)
        if (idx >= 0) this.servers.splice(idx, 1)
        try { this.opts.log(`副监听 ${addr}:${actual} 起不来（主监听不受影响）：${(e && e.message) || e}`) } catch { /* ignore */ }
        try { server.close(() => {}) } catch { /* ignore */ }
      }
    }
    if (this.disposed) { this._cleanupServer(); throw this._disposedError() }
    return { port: actual, addrs: this.servers.map((s) => { try { return s.address() } catch { return null } }) }
  }

  /** 1.9.77：关掉全部监听（rebind 用；不等回调，probe 时调 closeAllConnections） */
  async _closeAllListeners() {
    const list = this.servers.slice()
    this.servers = []
    this.server = null
    this._listening = false
    await Promise.all(list.map((old) => new Promise((resolve) => {
      let done = false
      const finish = () => { if (!done) { done = true; resolve() } }
      try { old.close(finish) } catch { finish() }
      try { old.closeAllConnections?.() } catch { /* ignore */ }
      setTimeout(finish, 2000).unref?.()
    })))
  }

  _cleanupServer() {
    const list = this.servers.slice()
    this.servers = []
    this.server = null
    this._listening = false
    for (const server of list) {
      try { server.close(() => {}) } catch { /* 未监听 */ }
    }
  }

  /** 审计 HC-08：dispose 幂等；返回的 Promise 在端口真正关闭后 resolve（可 await，也可继续 fire-and-forget） */
  dispose() {
    if (this._disposePromise) return this._disposePromise
    this.disposed = true
    // 第四轮 R4-SUP-04：先取消仍在等 listening/error 的 listen，否则 start()/rebind()
    // 里的 `_listenOn` 会永远挂起（dispose 后这些事件不会再来）。
    for (const cancel of [...(this._listenCancels || [])]) {
      try { cancel(this._disposedError()) } catch { /* ignore */ }
    }
    if (this.sweeper) { try { clearInterval(this.sweeper) } catch { /* ignore */ } this.sweeper = null }
    const stopPromises = []
    for (const s of this.slots.values()) {
      try {
        const r = this._kill(s)
        if (r && r.stopPromise) stopPromises.push(r.stopPromise)
      } catch { /* ignore */ }
    }
    // 1.9.20：router 共享进程不在槽位里，必须显式关停，否则 DSH 退出后残留
    for (const key of [...this._routers.keys()]) { try { this._killRouter(key) } catch { /* ignore */ } }
    if (this.job) { try { this.job.close() } catch { /* ignore */ } this.job = null }
    // 1.9.77 修 G0：监听可能是**一组**（双栈），逐条关，否则副监听会在
    // 插件卸载后继续占着端口——下次启动就变成"端口被占用"。
    const servers = this.servers.slice()
    this.servers = []
    this.server = null
    this._listening = false
    const serversClosed = new Promise((resolve) => {
      if (!servers.length) { resolve(); return }
      let pending = servers.length
      let settled = false
      const finish = () => {
        if (settled) return
        pending -= 1
        if (pending <= 0) { settled = true; resolve() }
      }
      for (const server of servers) {
        try { server.close(() => finish()) } catch { finish() }
        // 长连接 / SSE 可能让 close 迟迟不回调：dispose 语义是关停，直接断掉
        try { server.closeIdleConnections?.() } catch { /* ignore */ }
        try { server.closeAllConnections?.() } catch { /* ignore */ }
      }
    })
    const waitTasks = [serversClosed]
    if (stopPromises.length) waitTasks.push(Promise.allSettled(stopPromises))
    this._disposePromise = Promise.race([
      Promise.allSettled(waitTasks),
      new Promise((resolve) => {
        const t = setTimeout(resolve, 2000)
        t.unref?.()
      }),
    ]).then(() => {})
    return this._disposePromise
  }

  /* ------------------------------------------------------ 生命周期 */

  _assertAvailable({ internal = false } = {}) {
    if (this.disposed) throw statusError(503, 'supervisor disposed')
    if (internal && this._exclusiveContext.getStore()?.active) return
    if (this.switching) throw statusError(503, 'runtime switching')
    if (this.paused || this.opts.paused || this.opts.runtimeEnabled === false) {
      /**
       * 1.9.37：报错要能自解释。
       *
       * 原来这里只回 `runtime stopped`。对端看到这五个字完全不知道
       * 该怎么办——不知道是自己关过「按需启动」，也不知道去哪恢复，
       * 白排查了很久。
       *
       * 现在把三件事说清：是什么、为什么、怎么恢复。
       */
      throw statusError(503,
        '推理已停止：面板里的「按需启动」开关当前是关闭的，'
        + '所以不会自动拉起模型进程。'
        + '恢复方法：在 dsh-npu 面板点「启动推理」（或发送 POST /npu/runtime/start）。')
    }
  }

  /** 先阻止新请求，再等待已接纳的请求与启动排空；超时不回收进程。 */
  async withExclusive(callback, { timeoutMs = 30000 } = {}) {
    if (this.disposed) throw statusError(503, 'supervisor disposed')
    if (this.switching) throw statusError(409, 'another runtime operation is in progress')
    this.switching = true
    const context = { active: false }
    try {
      const deadline = Date.now() + Math.max(0, timeoutMs)
      while (this.busyGlobal > 0 || [...this.slots.values()].some((s) => s.busy > 0 || s.starting)) {
        if (this.disposed) throw statusError(503, 'supervisor disposed')
        if (Date.now() >= deadline) throw statusError(409, 'runtime is busy; exclusive operation timed out')
        await sleep(Math.min(20, Math.max(1, deadline - Date.now())))
      }
      if (this.disposed) throw statusError(503, 'supervisor disposed')
      context.active = true
      return await this._exclusiveContext.run(context, callback)
    } finally {
      context.active = false
      this.switching = false
    }
  }

  _assertGeneration(s, generation) {
    if (this.disposed || this.slots.get(s.id) !== s || s.enabled === false || s.generation !== generation) {
      throw statusError(503, 'model start cancelled')
    }
  }

  /**
   * 审计 R2-07：router 槽位的 ensure() 只保证共享 router 进程就绪，llama.cpp 模型仍可能
   * 处于 unloaded（空闲回收/LRU/从未加载）。agent 工具在 warming 分支只调用 ensure()，
   * 被 s.ready 短路，永远不会产生触发按需加载的真实请求 → npu_run 永远返回「正在加载」。
   *
   * 这里在 ensure(..., {warm:true}) 时，对未加载的 router 槽位后台发送一条 1-token
   * 真实 chat 请求（走自己的 loopback 代理，自动计入 busy/转发/模型加载），让模型真正
   * 开始加载。调用方仍立即返回 warming；下一次查询状态就会看到 loading/loaded。
   */
  _warmRouterModel(s) {
    if (!s || !s.routerKey || s.externalOwned || s._warmInFlight || this.disposed) return false
    let st = null
    try { st = this.status().slots.find((x) => x && x.id === s.id) || null } catch { /* ignore */ }
    // 已加载或已有请求正在加载时不重复点火；unknown（刚起的 router 尚未探测）应点火。
    if (st && (st.loadState === 'loaded' || st.loadState === 'loading' || st.starting === true)) return false
    const model = String(s.routerModel || s.alias || s.name || s.id || '').trim()
    if (!model) return false
    s._warmInFlight = true
    const isEmbed = s.embed === true
    const url = this.frontURLs.loopback + (isEmbed ? '/embeddings' : '/chat/completions')
    const body = JSON.stringify(isEmbed
      ? { model, input: 'ping' }
      : {
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          temperature: 0,
          stream: false,
          chat_template_kwargs: { enable_thinking: false },
        })
    try {
      Promise.resolve(fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(300000),
      })).then(async (res) => {
        let text = ''
        try { text = await res.text() } catch { /* ignore */ }
        if (!res.ok) {
          try { this.opts.log(`预热 router 槽位 ${s.id} 失败：HTTP ${res.status} ${String(text).slice(0, 240)}`) } catch { /* ignore */ }
        }
      }).catch((e) => {
        try { this.opts.log(`预热 router 槽位 ${s.id} 失败：${(e && e.message) || e}`) } catch { /* ignore */ }
      }).finally(() => { s._warmInFlight = false })
    } catch (e) {
      s._warmInFlight = false
      return false
    }
    return true
  }

  _isRouterSlotLoaded(s) {
    if (!s || !s.routerKey) return true
    if ((Number(s.busy) || 0) > 0 || s._warmInFlight) return true
    const router = this._routers.get(s.routerKey)
    if (!router) return false
    if (!(router.modelStates instanceof Map)) return !!s.ready
    const st = router.modelStates.get(String(s.routerModel || '')) || 'unknown'
    return st === 'loaded' || st === 'loading'
  }

  _isRouterSlotConfirmedUnloaded(s, selfBusy = 0) {
    if (!s || !s.routerKey) return false
    if ((Number(s.busy) || 0) > selfBusy || s._warmInFlight) return false
    const router = this._routers.get(s.routerKey)
    if (!router || !(router.modelStates instanceof Map)) return false
    return router.modelStates.get(String(s.routerModel || '')) === 'unloaded'
  }

  ensure(slotId, options = {}) {
    try {
      this._assertAvailable(options)
      options.signal?.throwIfAborted()
      const s = this.slots.get(slotId)
      if (!s) throw statusError(404, `unknown slot ${slotId}`)
      if (s.enabled === false) throw statusError(503, `slot ${slotId} disabled`)
      if (s.ready) {
        const selfBusy = Number(options && options.selfBusy) || 0
        if (s.routerKey && this._isRouterSlotConfirmedUnloaded(s, selfBusy) && typeof this.opts.beforeModelLoad === 'function') {
          return Promise.resolve().then(() => this.opts.beforeModelLoad(s)).then(() => {
            s.lastError = null
            if (options.warm) this._warmRouterModel(s)
            return s
          }).catch((e) => {
            const msg = String((e && e.message) || e || '模型加载受限').trim()
            const st = Number(e && e.status) || 503
            s.lastError = { status: st, message: msg.slice(0, 400), at: Date.now() }
            throw e
          })
        }
        if (options.warm) this._warmRouterModel(s)
        return Promise.resolve(s)
      }
      if (s.starting) {
        if (!options.warm) return s.starting
        return s.starting.then((r) => { this._warmRouterModel(s); return r })
      }
      const generation = s.generation
      s.lastError = null
      // 在任何异步钩子/复用探测之前登记，同槽位并发调用共享同一个 Promise。
      const starting = Promise.resolve().then(async () => {
        this._assertGeneration(s, generation)
        if (this.opts.beforeEnsure) await this.opts.beforeEnsure(s)
        this._assertGeneration(s, generation)
        /**
         * 1.9.20：llama.cpp 槽位走 router。
         *
         * 关键区别：**槽位本身不再有独立进程和端口**，它只是 router 里的一条 INI 记录。
         * 所以这里不做 spawn，只确保 router 起来了，然后把 router 端口写进 s.port——
         * 这样下游 `_forward` 的 `port: slot.port` 逻辑一个字都不用改。
         *
         * 模型什么时候真正加载进显存由 router 决定（默认首请求时按需加载），
         * 所以这里不校验「模型是否已加载」，只校验 router 是否可服务。
         */
        /**
         * 1.9.78：**外部托管后端**（新框架 Strata）。
         *
         * Strata 的官方启动方式是 `strata launch`：它自己下载引擎/模型、写 run config、
         * 调 runtime.start 起一个后台常驻服务，然后命令退出。也就是说
         * 「子进程退出」在它那里 = 启动完成，而不是别的后端里那个「进程死了」。
         *
         * 所以这条路径**不 spawn 任何常驻子进程**：把启动/停止交给注入的
         * externalService（lib/strata-service.mjs），supervisor 只接管它给出的端口，
         * 后续转发 / 路由 / 计费与其它后端完全一致（下游只看 s.port，不看进程）。
         *
         * 生命周期承诺因此要如实记在 s.externalOwned 上：停止时我们**必须**去调
         * Strata 自己的 stop，而不是像「接管已有进程」那样只解除关联。
         */
        const external = this.opts.externalService
        if (external && typeof external.handles === 'function' && external.handles(s)) {
          /**
           * 1.9.79 修：**启动途中被 killAll 时，外部服务会变成孤儿**。
           *
           * 时序：external.start() 里 strata launch 可能要几分钟~几小时（下载引擎/模型），
           * 这期间 s.externalOwned 还是 false（要等 start 返回才置 true）。用户此时点
           * 「停止推理」/ 切框架 → _kill(s) 看到 externalOwned=false，只清状态、
           * **不去调外部 stop**；而 launch 随后把服务拉起来，_assertGeneration 抛错后
           * catch 里的 _kill 仍看到 externalOwned=false。结果：Strata 在后台跑着占显存，
           * 插件这边认为它从没启动过（cleanupOwned 又会因为 live 有记录而跳过它）。
           *
           * 用 externalStarting 标记「正在启动」，_kill 据此也要去停。stop 走同一个
           * preset 队列，会排在 start 之后，不会把刚起来的服务漏掉。
           */
          s.externalStarting = true
          const startedAt = Date.now()
          let started
          try {
            started = await external.start(s)
          } finally {
            s.externalStarting = false
          }
          this._assertGeneration(s, generation)
          if (!started || started.ok !== true || !(Number(started.port) > 0)) {
            throw new Error((started && started.reason) || '外部推理引擎启动失败')
          }
          s.port = Number(started.port)
          /**
           * Strata 的 /v1/models 只认它自己的 id（`qwen4-35b-a3b-custom-<label>`），
           * 与插件对外的 alias 不同。记成 routerModel，转发时由 1.9.20 那套
           * 「parsed.model = slot.routerModel」统一改写 —— 不另写一份改写逻辑。
           */
          if (started.modelId) s.routerModel = String(started.modelId)
          // 1.9.82：记录冷启动耗时，自适应空闲阈值要用（加载越慢越不轻易回收）
          s.loadMs = Date.now() - startedAt
          s.ready = true
          s.external = true
          s.externalOwned = true
          s.starts += 1
          s.lastUsed = Date.now()
          this.opts.log(`slot ${s.id} ready :${s.port}（外部托管 ${s.backend || ''}）`)
          return s
        }
        const routerKey = this._routerKeyFor(s.backend)
        if (routerKey) {
          // 1.9.28：把 internal 透传给 _ensureRouter，否则 exclusive 事务内部
          // 启动 router 会被自己的 switching 标志挡下来（见 _ensureRouter 注释）
          const st = await this._ensureRouter(routerKey, { generation, internal: !!options.internal, excludeSlotId: s.id })
          /**
           * 1.9.73 修 P0-3：**await 之后必须重新断言代次**。
           *
           * 事故现场（真机复现）：
           *   用户点「启动推理」→ router 还在 `_waitRouterReady` 里等 →
           *   用户点「停止推理」/ 切框架（killAll 或 dispose）→
           *   本函数从 await 返回，**把已经死掉的 router 端口写进槽位并标 ready**。
           *
           * 后果：`ensure()` 开头有 `if (s.ready) return`，于是这个槽位永远短路，
           * 再也不重建 → 之后每次请求都 502 ECONNREFUSED 到那个死端口；
           * 而 `status()` 因为 router 记录已被删而显示「未运行」，
           * 用户看到的是「没在跑、但每次调用都失败」，只能重启插件。
           *
           * 上面 reusePort 分支（L754-757）在 await 之后就有这一句，router 分支漏了。
           * 抛 503 后会走 ensure() 的 `.catch` → `_kill(s)` 把槽位清干净。
           */
          this._assertGeneration(s, generation)
          const curRouter = this._routers.get(routerKey)
          if (!curRouter || curRouter !== st || curRouter.ready !== true) {
            throw statusError(503, `router(${routerKey}) 已失效，请重试`)
          }
          const media = (st.sections || []).find((x) => x.slotId === s.id)
          s.port = st.port
          // router 对外暴露的 model id = INI 段名（请求转发时要改写成它）
          s.routerModel = media ? media.section : (s.alias || s.id)
          s.ready = true
          s.external = false
          s.routerKey = routerKey
          s.lastUsed = Date.now()
          // 注意：此处仍是 starting 中，s.starting 尚未清空；
          // _warmRouterModel 看到 status().starting===true 会认为已在加载并直接返回 false。
          // warm 改为在 starting 完成后由下方 .then 触发。
          return s
        }
        if (s.reusePort) {
          const reusable = await this._probe(s.reusePort, s.alias || s.serveModel || s.model)
          this._assertGeneration(s, generation)
          if (reusable) {
            s.port = s.reusePort
            s.ready = true
            s.external = true
            s.lastUsed = Date.now()
            this.opts.log(`slot ${s.id} 接管已有进程 :${s.reusePort}`)
            return s
          }
        }
        return await this._spawn(s, generation)
      }).catch((e) => {
        // 第四轮 R4-SUP-03：只清理「自己这次启动」的失败。若 _clearRouterSlots 已清掉
        // s.starting（且推进了 generation）并已有新的 ensure 启动，旧 catch 不得再 _kill。
        if (s.generation === generation && this.slots.get(s.id) === s && s.starting === starting) {
          this._kill(s)
          const msg = String((e && e.message) || e || '模型加载失败').trim()
          const st = Number(e && e.status) || 503
          s.lastError = { status: st, message: msg.slice(0, 400), at: Date.now() }
        }
        throw e
      }).finally(() => {
        if (s.starting === starting) { s.starting = null; s.startingAt = 0 }
      })
      s.startingAt = Date.now()
      s.starting = starting
      if (options.warm) {
        // 首次 ensure(warm:true) 必须等 starting 结束（finally 已把 s.starting 清空）后再点火；
        // 否则 _warmRouterModel 会因 status().starting===true 静默放弃，模型永远 unloaded。
        starting.then((r) => { try { this._warmRouterModel(s) } catch { /* ignore */ } return r }, () => {})
      }
      return starting
    } catch (e) {
      return Promise.reject(e)
    }
  }

  async _spawn(s, generation = s.generation) {
    this._assertGeneration(s, generation)
    // 1.9.82：记录加载起点（就绪时算出 loadMs，供自适应空闲阈值用）
    s.loadStartedAt = Date.now()
    const port = await freePort()
    this._assertGeneration(s, generation)
    s.port = port
    const serveModel = s.serveModel || s.model
    const fromFile = typeof this.opts.argsFor === 'function' ? this.opts.argsFor(s) : null
    const rawArgs = fromFile
      || s.args
      || ['serve', '{model}', '--host', '127.0.0.1', '--port', '{port}', '--ctx-len', '{ctx}']
    /**
     * 1.9.82：启动参数文件里**写死**了 `-c 16384` 时，用户意图优先于面板槽位值。
     * 只有模板是 `-c {ctx}` 占位符（或没有 -c）时，才让 contextWindow 覆盖模板——
     * 这保留了 1.9.77 修的「模板硬编码默认值盖掉面板设置」那条路径。
     */
    const ctxLocked = !!(fromFile && fromFile.__ctxLocked)
    // 第七轮：argsForSlot 已替换过的参数不再二次展开；否则模型路径里字面的 {port}/{ctx} 会被改写。
    const preSubstituted = !!(fromFile && fromFile.__preSubstituted)
    const args = rawArgs.map((a) => {
      const text = String(a)
      if (preSubstituted) return text
      return text
        .replaceAll('{serveModel}', serveModel)
        .replaceAll('{model}', serveModel)
        .replaceAll('{port}', String(port))
        .replaceAll('{ctx}', String(s.contextWindow || 8192))
    })
    /**
     * 1.9.77 修：**单进程路径下 `contextWindow` 必须赢过模板里的 `-c`**。
     *
     * 模板（buildSlotArgs）把 `-c 4096` 硬编码进了 args，而这里只替换 `{ctx}`
     * 占位符——模板里根本没有占位符，所以用户在面板把上下文长度改成 16384，
     * 单进程路径下仍然是 4096，且日志里看不出任何异常。
     *
     * router 路径早就正确：结构字段 `ctx-size` 的 emit 排在模板之后，后写覆盖。
     * 这里补上同样的语义——结构字段赢过模板，但**输给 preset**
     * （preset 在下面才追加，天然覆盖这里写的值）。
     */
    if (s.contextWindow && ctxLocked) {
      try { this.opts.log(`slot ${s.id} 启动参数文件写死了上下文（-c），面板设置 ${s.contextWindow} 不覆盖它`) } catch { /* ignore */ }
    }
    if (s.contextWindow && !ctxLocked) {
      const wantCtx = String(Number(s.contextWindow) || 8192)
      for (let i = 0; i < args.length; i += 1) {
        if ((args[i] === '-c' || args[i] === '--ctx-size') && i + 1 < args.length) { args[i + 1] = wantCtx; break }
        if (args[i].startsWith('--ctx-size=')) { args[i] = '--ctx-size=' + wantCtx; break }
      }
    }
    /**
     * 1.9.79 修：**单进程路径也要认 `slot.mmproj`**。
     *
     * 历史上 `--mmproj` 只来自 `slot.args`（slotFor 的模板里塞了一份）。于是同一个投影
     * 文件有**两份数据**：结构字段 `slot.mmproj` 与 args 里的 `--mmproj`。
     * 两份一旦不一致就会打架：
     *   - router 模式按结构字段 emit INI，args 里那份又被模板翻译一次（后写覆盖）；
     *   - 配置里把 mmproj 清空（例如 embedding 槽位自动修正），args 里的那份仍然生效。
     * 现在结构字段是唯一事实来源：args 没写就补上，写了由 config 的归一化同步。
     */
    if (s.mmproj && !args.some((a) => a === '--mmproj' || a === '-mm' || String(a).startsWith('--mmproj='))) {
      args.push('--mmproj', String(s.mmproj))
    }
    // 2026-12-23：单进程路径也默认挂载 MTP 草稿，与 router INI 的 model-draft/spec-type 对齐；
    // 放在 preset/extraArgs 之前，用户手填的参数（后追加）仍可覆盖。
    if (s.mtp) {
      if (!args.some((a) => a === '--model-draft' || a === '-md' || a === '--spec-draft-model' || String(a).startsWith('--model-draft=') || String(a).startsWith('--spec-draft-model='))) {
        args.push('--model-draft', String(s.mtp))
      }
      if (!args.some((a) => a === '--spec-type' || String(a).startsWith('--spec-type='))) {
        args.push('--spec-type', 'draft-mtp')
      }
    }
    // 特殊表放置策略（如 Qwen4 NGM/PLE 表）：disk 启用硬盘按需映射（mmap，禁用 mlock）
    if (s.tablePlacement === 'disk') {
      if (!args.some((a) => a === '--mmap' || a === '--no-mmap' || a === '--mlock' || String(a).startsWith('--mmap='))) {
        args.push('--mmap')
      }
    }
    if (s.embed && (!s.backend || s.backend === 'flm') && !args.includes('--embed')) args.push('--embed', '1')
    /**
     * 1.9.52：**单进程路径也要认 `preset`**。
     *
     * 之前只有 router 的 `buildPresetIni()` 读 `slot.preset`，这条路完全无视它——
     * 于是同一个图形界面参数，在 router 模式下生效、在单进程模式下静默失效。
     * 现在用 `presetToArgs()` 把它翻成命令行 token。
     *
     * 顺序：模板 args → preset → extraArgs（后者覆盖前者，与 router 一致）。
     */
    args.push(...presetToArgs(filterPresetForSlot(s.preset, s)))
    args.push(...(s.extraArgs || []).map(String))
    /**
     * 1.9.82：KV 策略默认值（固定 Q8 量化 + Flash Attention + 内存 prompt cache + 落盘目录）。
     * 启动参数文件里已显式写的项不会被覆盖；argsFor 已经补过的话这里幂等跳过。
     */
    if (String(s.backend || '').startsWith('llamacpp')) {
      const kv = applyKvDefaults(args, this._kvDataRoot())
      args.length = 0
      args.push(...kv)
    }
    /**
     * 1.9.82：MoE 自动分层。
     * 默认模板是 `-ngl all`（全放 GPU）；显存放不下时，这里按空闲显存
     * 自动补 `--n-cpu-moe N`（或 `--cpu-moe`），把前 N 层专家留 CPU。
     * 用户显式设了任何卸载参数时一律不插手。
     */
    this._applyMoeAuto(s, args)
    // 自定义参数保持原样，但禁止显式把后端监听到公网/局域网以绕过代理鉴权。
    for (let i = 0; i < args.length; i += 1) {
      const host = args[i] === '--host' ? args[i + 1] : args[i].startsWith('--host=') ? args[i].slice(7) : null
      if (host !== null && !isLoopbackHost(stripBrackets(host))) throw statusError(400, 'backend host must be loopback')
    }
    const exe = (typeof this.opts.exeForSlot === 'function' ? this.opts.exeForSlot(s) : '') || s.exePath || this.opts.exePath
    const env = typeof this.opts.envForSlot === 'function' ? this.opts.envForSlot(s) : undefined
    const cwd = typeof this.opts.cwdForSlot === 'function' ? this.opts.cwdForSlot(s) : s.cwd
    this._assertGeneration(s, generation)
    const proc = spawn(exe, args, {
      windowsHide: true, detached: false,
      // 1.8.0：只接 stderr（llama.cpp 的设备日志走 stderr），stdout 仍然丢弃，
      // 避免把就绪探测/模型输出读进内存；FLM 槽位不接，行为与 1.7 一致。
      stdio: ['ignore', 'ignore', this._captureDeviceOutput(s) ? 'pipe' : 'ignore'],
      env: { ...process.env, ...this.opts.env, ...sanitizeSlotEnv(s.env), ...env },
      ...(cwd ? { cwd } : {})
    })
    s.proc = proc
    s.external = false
    s.ready = false
    s.lastUsed = Date.now()
    s.starts += 1
    if (this._captureDeviceOutput(s) && proc.stderr) {
      s.outputTail = ''
      s.deviceTailVer = 0
      s.deviceCache = null
      s.deviceCacheVer = -1
      try { proc.stderr.setEncoding('utf8') } catch { /* 测试替身可能没有 setEncoding */ }
      proc.stderr.on('data', (chunk) => {
        const cap = Math.max(1024, Number(this.opts.outputTailBytes) || 64 * 1024)
        s.outputTail = (s.outputTail + String(chunk)).slice(-cap)
        s.deviceTailVer += 1
      })
    }

    let exited = false
    let failure = ''
    const clearCurrent = () => {
      if (s.proc === proc && s.generation === generation) {
        s.proc = null
        s.ready = false
        s.port = 0
      }
    }
    proc.on('error', (e) => {
      exited = true
      failure = `启动 ${exe} 失败：${e && e.message}`
      clearCurrent()
      this.opts.log(`slot ${s.id} spawn error: ${e && e.message}`)
    })
    proc.on('exit', (code, signal) => {
      exited = true
      failure = `模型引擎启动失败（退出码 ${code ?? signal}）`
      clearCurrent()
      this.opts.log(`slot ${s.id} exited code=${code} signal=${signal || ''}`)
    })
    if (this.job && proc.pid) {
      // 1.9.73：失败不该让启动失败（退一步还有「继承父 Job」兜底），但要计数给自检看
      try {
        const ok = this.job.assign(proc.pid)
        if (ok !== false) this.jobAssigns += 1
      } catch (e) {
        try { this.opts.log(`slot ${s.id} 加入 Job 失败（可忽略）：${(e && e.message) || e}`) } catch { /* ignore */ }
      }
    }

    const expectModel = this.opts.probeModelCheck === false ? undefined : s.alias || serveModel
    const deadline = Date.now() + this.opts.readyTimeoutSec * 1000
    while (Date.now() < deadline) {
      this._assertGeneration(s, generation)
      if (exited) throw new Error(failure)
      const ready = await this._probe(port, expectModel)
      this._assertGeneration(s, generation)
      if (exited || s.proc !== proc) throw new Error(failure || 'model process changed')
      if (ready) {
        s.ready = true
        // 1.9.82：冷启动耗时（含进程启动 + 模型加载 + 就绪探测）
        s.loadMs = Date.now() - (s.loadStartedAt || Date.now())
        s.lastUsed = Date.now()
        this.opts.log(`slot ${s.id} ready :${port} pid=${proc.pid}（加载 ${Math.round(s.loadMs / 100) / 10}s）`)
        return s
      }
      await sleep(250)
    }
    throw new Error(`模型 ${s.model} 在 ${this.opts.readyTimeoutSec}s 内没有就绪`)
  }

  /**
   * 端口就绪探测。
   * 审计 R-08/R-09：给了 expectModel 时要校验 `/v1/models` 的 `data[].id` 是不是这个模型，
   * 避免端口被别的进程（或上一个槽位的进程）占用时误判 ready、把请求喂给错误的模型。
   */
  async _probe(port, expectModel, timeoutMs) {
    try {
      /**
       * 1.9.79：超时可注入（默认仍是 1500ms）。
       *
       * 测试并行跑时 CPU 争抢会让本地回环请求偶发超过 1500ms，那是测试环境的抖动，
       * 不该被当成「探测逻辑有 bug」。生产调用不传第三个参数，行为完全不变。
       */
      const probeMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 1500
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(probeMs) })
      if (!r.ok) return false
      let ids = []
      try {
        const j = await r.json()
        ids = Array.isArray(j && j.data)
          ? j.data.map((d) => (d && typeof d.id === 'string' ? d.id : '')).filter(Boolean)
          : []
      } catch { return false } // 200 但不是 JSON：不是 OpenAI 兼容后端
      if (!ids.length) return false
      return !expectModel || ids.some((id) => this._modelMatches(id, expectModel))
    } catch { return false }
  }

  _modelMatches(id, expectModel) {
    const a = String(id || '')
    const b = String(expectModel || '')
    if (!a || !b) return false
    const basename = (value) => value.replaceAll('\\', '/').replace(/\/+$/, '').split('/').pop()
    return a === b || ((/[\\/]/.test(a) || /[\\/]/.test(b)) && basename(a) === basename(b))
  }

  _kill(s) {
    const proc = s.proc
    const external = s.external
    /**
     * 1.9.73 修 P1-3：**router 承载的槽位要真的关掉背后的共享进程**。
     *
     * 事故现场：面板「回收槽位」（文案写着「立刻腾出显存」）点了之后，
     * 槽位在界面上变「未运行」，但 llama-server 进程与该模型占的显存一点没动；
     * 接着再加载一个大模型就 OOM。`removeSlot` 同理：配置删了，进程还在。
     *
     * 根因：router 槽位**没有自己的进程**（`s.proc` 恒 null），
     * 下面 `if (!proc) return` 直接返回——什么也没杀。而 router 侧只有
     * 「整棵 taskkill」一条路（没有单模型卸载接口），所以这里只能整组回收。
     *
     * 语义必须诚实：回收一个 router 槽位 = 关掉共享进程 = 同框架其它模型一起没。
     * 返回值把这件事告诉调用方，由面板给出正确文案（而不是假装只回收了一个）。
     *
     * @returns {{killed: boolean, reason?: string, shared?: string[]}}
     */
    const routerKey = s.routerKey
    /**
     * 1.9.78：**外部托管服务要真的停**。
     *
     * 这里的 external 有两层：
     *   - 1.9.20 的「接管已有进程」：不是我们起的，只能解除关联（往下的 early return）；
     *   - 1.9.78 的 externalOwned：是本插件通过 externalService 起的（Strata），
     *     它没有 s.proc，如果也走 early return 就会「界面显示已停止、GPU 显存一点没还」，
     *     正是 1.9.73 修过的那类谎报。所以这里必须去调后端自己的 stop。
     */
    /**
     * 1.9.79：`externalStarting` 也要算成「归我们管」。
     * 否则启动途中被 killAll，那个还在 launch 的服务就没人停了（详见 _ensure 里那段）。
     */
    const owned = s.externalOwned === true || s.externalStarting === true
    s.externalStarting = false
    s.generation += 1
    s.proc = null
    s.ready = false
    s.port = 0
    s.starting = null
    s.startingAt = 0
    s.loadingStartedAt = 0
    s.deviceCache = null
    s.deviceCacheVer = -1
    s.external = false
    s.externalOwned = false
    if (owned) {
      /**
       * 1.9.79 修：**不要清 `routerModel`**。
       *
       * 它是这个槽位对外的 model id（Strata 自己那串 `qwen4-...-custom-<label>`）。
       * `/v1/models` 广告的就是它，客户端会**原样回传**。清掉之后：
       *   1. `_pickSlot` 的 byRouter 分支匹配不到，`modelIdsOf` 里也没有这串 id
       *      → 直接 404「model is not enabled」；
       *   2. 而用户手里的 id 明明是插件自己给的 —— 回收一次空闲槽位就变成
       *      「列表里还在、拿它调不通」，只能换 alias 才行。
       *
       * 原注释担心「继续按 model id 可路由会把请求导到不存在的服务上」：不会。
       * `_pickSlot` 命中后 `_forward` 第一步就是 `ensure()`，它会重新 external.start()
       * 并把 routerModel 换成新值。保留旧 id 正好保住按需加载语义。
       */
      const ext = this.opts.externalService
      // stop 可能要走 drain（Strata 默认 180s），绝不能阻塞 _kill 的同步返回：
      // 调用方（回收/切框架/dispose）都在等它立刻返回。
      const stopPromise = Promise.resolve()
        .then(() => (ext && typeof ext.stop === 'function' ? ext.stop(s) : { ok: true }))
        .then((r) => {
          if (r && r.ok === false) this.opts.log(`停止外部引擎 ${s.id} 失败：${r.reason || '未知原因'}`)
        })
        .catch((e) => this.opts.log(`停止外部引擎 ${s.id} 异常：${(e && e.message) || e}`))
      return { killed: true, reason: 'external-owned', stopPromise }
    }
    /**
     * 1.9.20：router 槽位没有自己的进程，`s.proc` 恒为 null。
     * 这里额外把 router 相关字段清掉，避免槽位被删后 `routerModel` 还留着，
     * 导致下次请求把 model 改写成已不存在的段名。
     */
    s.routerModel = null
    s.routerKey = null
    if (routerKey && !external) {
      const shared = [...this.slots.values()]
        .filter((x) => x !== s && x.routerKey === routerKey)
        .map((x) => x.id)
      this._killRouter(routerKey)
      return { killed: true, reason: 'router', shared }
    }
    // 外部服务只解除关联；旧的启动/exit 回调也不能再修改当前槽位。
    if (external || !proc || proc.exitCode != null) return { killed: false, reason: external ? 'external' : 'not-running' }
    try {
      if (process.platform === 'win32' && proc.pid) {
        const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.on('error', (e) => this.opts.log(`taskkill ${proc.pid} 失败：${e.message}`))
      } else {
        proc.kill('SIGTERM')
      }
    } catch (e) { this.opts.log(`停止 slot ${s.id} 失败：${e.message}`) }
    return { killed: true, reason: 'process' }
  }

  _sweepIdle() {
    // 审计 R-15：hybrid 长请求期间（或任何显式 beginBusy 的区间）不回收引擎
    // 1.9.126：调用完成（CD）优先于一切显存/空闲回收。只要还有请求在途、
    // 或槽位正在启动/外部启动，整轮 sweep 一律让路 —— 不是只跳过那个忙槽位，
    // 连其它空闲槽位也不动；哪怕显存见底直接 OOM，也等最后一个调用结束后再收。
    if (this.switching || this.disposed || this._hasCallInFlight()) return
    const now = Date.now()
    for (const s of this.slots.values()) {
      // 只回收「已经就绪、没有请求在飞」的进程。
      // 少了 s.ready 这一条，正在加载的模型会被当成空闲（lastUsed 还是 0）当场杀掉。
      if (!s.ready || s.busy > 0) continue
      /**
       * 1.9.78：外部托管服务（Strata）没有 s.proc，但同样会占着显存。
       * 它必须参与空闲回收，否则「按需加载」对 Strata 就名存实亡。
       * 常驻（keepLoaded）语义与其它后端一致：只跳过空闲回收，手动/停推理照旧。
       */
      if (s.externalOwned) {
        if (s.keepLoaded) continue
        // 1.9.82：自适应阈值（加载慢的不轻易回收；Strata 另有引擎级 idle_unload）
        const idle = this._effectiveIdle(s)
        if (idle > 0 && now - s.lastUsed > idle * 1000) {
          this.opts.log(`slot ${s.id} idle ${idle}s → evict（外部托管）`)
          this._kill(s)
        }
        continue
      }
      if (!s.proc || s.external) continue
      /**
       * 1.9.70：**常驻槽位不参与空闲回收**（用户在面板点了「常驻 ON」）。
       *
       * 只管这一条路径：手动 slot/evict、停推理、删槽位、切框架、dispose 照旧能杀。
       * 「常驻」= 不因空闲被卸，不是「杀不死」。
       */
      if (s.keepLoaded) continue
      const idle = this._effectiveIdle(s)
      if (idle > 0 && now - s.lastUsed > idle * 1000) {
        this.opts.log(`slot ${s.id} idle ${s.idleSec}s → evict（自适应 ${idle}s）`)
        this._kill(s)
      }
    }
    /**
     * 1.9.20：router 空闲回收。
     *
     * router 槽位没有 s.proc，上面那个循环天然跳过它们——但 router 进程本身
     * 仍然会一直占着显存。所以这里单独判断：**该 router 下所有槽位都空闲超时**
     * 才回收整个 router 进程。
     *
     * 为什么必须「全部」空闲：router 是共享的，只要还有一个模型在被用，
     * 杀掉进程会连带打断在跑的那个模型。
     *
     * 一个 router 都没在跑时也不主动拉起——保持"按需启动"的既有语义。
     */
    for (const [key, st] of [...this._routers]) {
      if (!st.ready || !st.proc) continue
      const home = [...this.slots.values()].filter((s) => s.routerKey === key)
      if (!home.length) { this._killRouter(key); continue }
      if (home.some((s) => s.busy > 0)) continue
      /**
       * 1.9.70：**router 常驻按进程生效**。
       *
       * router 是一个进程承载 N 个模型，`_killRouter` 走 `taskkill /T /F` 会
       * **杀整棵进程树**（在跑的那几个模型一起没）。插件也没有「只卸载 router 内
       * 单个模型」的接口。所以只要组里还有一个常驻槽位，整个 router 就不自动回收。
       *
       * 反过来说：常驻 = 「这个共享进程常驻」，不是「这一个模型钉子焊在显存里」。
       * 面板文案与 README 必须这么说，否则用户会以为单独钉住了某个模型。
       *
       * 注意**不能**用 `idleSec: 0` 来表达常驻：下面取的是组内**最大** idleSec，
       * 单个槽位设 0 仍会被别的槽位的 60s 拖着一起回收。
       */
      if (home.some((s) => s.keepLoaded)) continue
      const idleSecs = home.map((s) => this._effectiveIdle(s))
      // 每个槽位有自己的 idleSec，取**最大**的那个：最保守，避免刚用过就被收
      const maxIdle = Math.max(0, ...idleSecs)
      if (!maxIdle) continue
      const lastUsed = Math.max(0, ...home.map((s) => s.lastUsed || 0))
      if (now - lastUsed > maxIdle * 1000) {
        this.opts.log(`router ${key} 全部槽位空闲 ${maxIdle}s → 回收`)
        this._killRouter(key)
      }
    }
    /**
     * 1.9.82：**显存压力回收**放在最后。
     * 先让正常空闲回收跑完；仍然不够低才按 LRU 动一个槽位。
     * 关掉总开关（lazyLoad.enabled=false）时完全不参与。
     */
    this._reapForVram()
  }

  /* ---------------------------------------------- 1.9.82 懒加载 / 显存策略 */

  /** 数据根（KV 落盘目录等要用）。允许传函数，配置改完立刻生效。 */
  _kvDataRoot() {
    try {
      const raw = typeof this.opts.dataRoot === 'function' ? this.opts.dataRoot() : this.opts.dataRoot
      return String(raw || '')
    } catch { return '' }
  }

  /** 懒加载配置。允许传函数：面板改完设置立刻生效，不用等 supervisor 重建。 */
  _lazy() {
    try {
      const raw = typeof this.opts.lazyLoad === 'function' ? this.opts.lazyLoad() : this.opts.lazyLoad
      return raw && typeof raw === 'object' ? raw : {}
    } catch { return {} }
  }

  /**
   * 自适应空闲阈值：**空闲时间不低于一次冷启动耗时**。
   *
   * 只做下限保护，不做激进放大：加载 3 秒的小模型仍然按用户配置的 60 秒回收
   * （重载只要 3 秒，没必要保守）；加载 120 秒的大模型，空闲阈值至少 120 秒，
   * 避免「刚卸完又来请求」反复冷启动。
   * 用户显式配的 idleSec 仍然是基线，自适应只可能把下限抬到 loadMs（封顶 900s）。
   */
  _effectiveIdle(s) {
    const base = Number(s && s.idleSec) || 0
    const ll = this._lazy()
    if (ll.adaptiveIdle === false) return base
    const loadMs = Number(s && s.loadMs) || 0
    if (!(loadMs > 0)) return base
    return Math.max(base, Math.min(900, Math.round(loadMs / 1000)))
  }

  /**
   * 1.9.126：是否有调用还没看到完成（CD）——在途请求、启动中（含 Strata 外部启动）。
   * busyGlobal 覆盖 hybrid 等显式占用的长请求；slot.busy 覆盖代理转发中的调用。
   * 只看「有没有任何一个还在跑」，所以哪怕还有其它空闲槽位，显存回收也不插手。
   */
  _hasCallInFlight() {
    if (this.busyGlobal > 0) return true
    for (const s of this.slots.values()) {
      if ((Number(s.busy) || 0) > 0 || s.starting || s.externalStarting) return true
    }
    return false
  }

  /**
   * GPU 剩余显存（MB），5 秒缓存。
   *
   * 只服务「显存压力回收」：拿不到就返回 null，调用方跳过——
   * 绝不因为采样失败就乱杀进程。异步采样，本次先返回上一次的值。
   */
  _vramSample() {
    const now = Date.now()
    const missingUntil = this._vramMissingUntil || 0
    if (now < missingUntil) return null
    if (now - (this._vramAt || 0) < 5000) return this._vramSampleValue === undefined ? null : this._vramSampleValue
    if (process.platform !== 'win32') { this._vramSampleValue = null; return null }
    if (this._vramInFlight) return this._vramSampleValue === undefined ? null : this._vramSampleValue
    this._vramAt = now
    this._vramInFlight = true
    try {
      const child = spawn('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'], { windowsHide: true })
      let out = ''
      let settled = false
      const finish = (val, isMissing = false) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._vramInFlight = false
        this._vramSampleValue = val
        if (isMissing) this._vramMissingUntil = Date.now() + 5 * 60 * 1000
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish(null, false)
      }, 4000)
      if (typeof timer.unref === 'function') timer.unref()
      if (child.stdout) child.stdout.on('data', (c) => { out = (out + String(c)).slice(-400) })
      if (child.stderr) child.stderr.resume()
      child.on('error', (err) => finish(null, !!(err && err.code === 'ENOENT')))
      child.on('close', (code) => {
        if (code !== 0) return finish(null, false)
        const line = String(out).split(/\r?\n/).map((x) => x.trim()).find(Boolean) || ''
        const parts = line.split(',').map((x) => Number(String(x).trim()))
        const free = parts[0]
        finish(Number.isFinite(free) && free >= 0
          ? { free, total: Number.isFinite(parts[1]) ? parts[1] : 0 }
          : null, false)
      })
    } catch (err) {
      this._vramInFlight = false
      this._vramSampleValue = null
      if (err && err.code === 'ENOENT') this._vramMissingUntil = Date.now() + 5 * 60 * 1000
    }
    return this._vramSampleValue === undefined ? null : this._vramSampleValue
  }

  /** 兼容旧调用：只关心剩余显存的地方用这个 */
  _vramFreeMB() {
    const s = this._vramSample()
    return s ? s.free : null
  }

  /**
   * 显存压力回收（与「空闲 N 秒」互补）。
   *
   * GPU 剩余显存低于 `minFreeVramMB` 时，即使没到 idleSec 也按 LRU 回收
   * 一个**不忙的**槽位。一次只收一个——杀进程后显存释放有延迟，等下一轮
   * （3s）再看，避免一口气把用户正在用的都收了。
   *
   * 常驻（keepLoaded）默认不动；只有 `preemptKeepLoaded=true`，或显存低到
   * `minFree/2` 以下（已经是 OOM 边缘）才纳入。router 组不在这里收：
   * 它的 `_kill` 会连坐整组，交给 router 自己的空闲回收。
   */
  _reapForVram() {
    const ll = this._lazy()
    if (ll.enabled === false) return
    // 1.9.126：显存压力回收永远排在调用完成之后；调用未完成时连采样/挑 victim 都不做。
    if (this.switching || this.disposed || this._hasCallInFlight()) return
    const minFree = Math.max(0, Number(ll.minFreeVramMB) || 0)
    if (!minFree) return
    /**
     * 1.9.127：调用结束后还有空闲 CD（冷却）窗口 —— 显存压力回收的优先级排在 CD 之后。
     * 只要还有任一就绪槽位处在自己的 CD 内（最近一次调用/启动距今不足 idleSec），
     * 即使显存余量已经见底也不回收；等最后一个调用的 CD 走完，下一轮 sweep 才轮到压力回收。
     * 这里用 _effectiveIdle（含自适应下限），与空闲回收用同一口径。idleSec=0 表示无 CD 等待。
     */
    const now = Date.now()
    for (const s of this.slots.values()) {
      if (!s.ready || s.enabled === false) continue
      const idle = this._effectiveIdle(s)
      if (idle > 0 && now - (Number(s.lastUsed) || 0) < idle * 1000) return
    }
    // 没有能回收的槽位就别起 nvidia-smi（空闲时每 3 秒一次的采样也是一种浪费）
    if (![...this.slots.values()].some((s) => s.ready && s.busy === 0 && s.enabled !== false && !s.routerKey)) return
    const free = this._vramFreeMB()
    if (free === null || free >= minFree) return
    const hard = free < Math.max(256, Math.floor(minFree / 2))
    // 只有「用户允许抢占」或「已经在 OOM 边缘」时，常驻才和普通槽位一起按 LRU 排；
    // 否则常驻永远排在最后（宁可先收普通槽位）。
    const allowPreempt = ll.preemptKeepLoaded === true || hard
    const cands = [...this.slots.values()]
      .filter((s) => s.ready && s.busy === 0 && s.enabled !== false && !s.routerKey)
      .filter((s) => s.keepLoaded !== true || allowPreempt)
      .sort((a, b) => {
        if (!allowPreempt) {
          return a.keepLoaded === b.keepLoaded
            ? (a.lastUsed || 0) - (b.lastUsed || 0)
            : (a.keepLoaded ? 1 : -1)
        }
        return (a.lastUsed || 0) - (b.lastUsed || 0)
      })
    const victim = cands[0]
    if (!victim) return
    this.opts.log(`显存压力回收 slot ${victim.id}（free ${free} MB < ${minFree} MB${victim.keepLoaded ? '，含常驻' : ''}）`)
    this._kill(victim)
  }

  /**
   * 1.9.82：MoE 自动分层。
   *
   * 只在「llama.cpp 后端 + 用户没显式设卸载参数 + 本机有 NVIDIA 显存数据」时介入。
   * 决策逻辑在 lib/moe-plan.mjs（纯函数、可单测），这里只负责取数与注入：
   * 显存够 → 不动（保持 -ngl all）；不够 → 补 `--n-cpu-moe N` 或 `--cpu-moe`。
   * 注意 llama.cpp 的 `-ngl all` 与 `--n-cpu-moe` 可以同时用：层都交给 GPU 调度，
   * 只有专家权重按 N 留 CPU。
   */
  /**
   * 1.9.103：`opts.stableBudget` —— router 模式专用。
   *
   * 事故现场（2026-12-08 16:00 真机日志）：
   *   15:56 chat 首次加载 → 「预算 13867MB → 前 29/40 层专家留 CPU」
   *   16:00 一次 memory embedding 请求进来 → routerPresetFor 重新生成 INI，
   *        此时 chat 已占 11.9GB，free 只剩 2.3GB → 「预算 2355MB → 全部专家留 CPU」
   *        → INI 的 n-cpu-moe 从 29 变成 --cpu-moe → signature 变了
   *        → 「router llamacpp-cuda 模型清单变化，重启以生效」→ **刚加载的 chat 被卸载**。
   *
   * 也就是说：每用一个别的模型（memory / translate），MoE 预算就按「当前剩余显存」
   * 重算一次，结果必然比第一次更保守，INI 跟着变，router 跟着重启、把在场模型全丢掉。
   * 随后 chat 的下一次请求又要重新读 33GB —— 用户感受就是「聊两句就卡几分钟」。
   *
   * 修法：router 模式按「假设只有本模型」的预算算（显存总量 - 固定预留），
   * 结果与当前占用无关、INI 稳定。多模型同时驻留时的显存竞争交给 llama.cpp
   * 的 `--models-memory-margin` + LRU 驱逐（1.9.44 已配 1536MB）。
   * 单进程模式仍用实时剩余显存（那个模型独占，越准越好）。
   */
  _applyMoeAuto(s, args, opts = {}) {
    if (s && s.cpuOnly === true) return false
    const ll = this._lazy()
    if (ll.moeAuto === false) return false
    if (!String((s && s.backend) || '').startsWith('llamacpp')) return false
    if (!Array.isArray(args)) return false
    const has = (list, names) => Array.isArray(list) && list.some((a) => {
      const t = String(a)
      return names.some((n) => t === n || t.startsWith(n + '='))
    })
    const moeFlagNames = ['-ncmoe', '--n-cpu-moe', '-cmoe', '--cpu-moe', '-ot', '--override-tensor', '-amb', '--moe-cache-fit']
    const presetObj = s && s.preset && typeof s.preset === 'object' ? s.preset : null
    const hasPresetMoe = !!(presetObj && ['n-cpu-moe', 'cpu-moe', 'override-tensor', 'moe-cache-fit'].some((k) => presetObj[k] != null && String(presetObj[k]).trim() !== '' && String(presetObj[k]).trim().toLowerCase() !== 'false'))
    if (has(args, moeFlagNames) || has(s && s.extraArgs, moeFlagNames) || hasPresetMoe) return false
    const model = String((s && (s.serveModel || s.model)) || '')
    if (!model || /^(\\\\|\/\/)/.test(model)) return false
    try {
      if (!fs.existsSync(model)) return false
      const meta = readGgufLimits(model)
      if (!meta) return false
      const isMoe = Number(meta.expertCount) > 1
      const blocks = Number(meta.blockCount) || 0
      if (!isMoe && !(blocks > 0)) return false
      const sizeMB = Math.round(fs.statSync(model).size / 1048576)
      // 优先读取统一分层运行池的热层/温层预算（支持 NVIDIA + AMD/Intel + 外部占用扣除），拿不到再退回 _vramSample()
      const poolBudget = (typeof this.opts.getPoolBudget === 'function')
        ? (() => { try { return this.opts.getPoolBudget(s) } catch { return null } })()
        : null
      const vram = this._vramSample()
      const totalMB = (poolBudget && Number(poolBudget.hotTotalMB) > 0)
        ? Number(poolBudget.hotTotalMB)
        : (vram ? Number(vram.total) || 0 : 0)
      const reserveMB = Number(opts.reserveMB) > 0 ? Number(opts.reserveMB) : 1536
      let freeMB = 0
      let marginIncluded = false
      if (Number(opts.hotBudgetMB) > 0) {
        freeMB = Number(opts.hotBudgetMB)
        marginIncluded = true
      } else if (opts.stableBudget && totalMB > 0) {
        freeMB = Math.max(0, totalMB - reserveMB)
        marginIncluded = true
      } else if (poolBudget && Number(poolBudget.hotEffectiveMB) > 0) {
        freeMB = Number(poolBudget.hotEffectiveMB)
        marginIncluded = true
      } else if (vram) {
        freeMB = opts.stableBudget && Number(vram.total) > 0
          ? Math.max(0, Number(vram.total) - reserveMB)
          : vram.free
        marginIncluded = !!(opts.stableBudget && Number(vram.total) > 0)
      }
      if (!(freeMB > 0)) return false
      // 2026-12-23：自动挂载的 mmproj / MTP 也是显存开销，预算里必须扣掉；
      // 否则只按主模型大小算出的 n-cpu-moe 偏小，chat 会因显存不足 500（实测）。
      let extraMB = 0
      for (const key of ['mmproj', 'mtp']) {
        const f = s[key]
        if (!f || /^(\\\\|\/\/)/.test(String(f))) continue
        try { if (fs.existsSync(f)) extraMB += Math.round(fs.statSync(f).size / 1048576) } catch { /* ignore */ }
      }

      const breakdown = readGgufTensorBreakdown(model)
      const tableInVram = s.tablePlacement === 'vram'
      const effectiveBreakdown = breakdown
        ? (tableInVram
          ? { ...breakdown, denseMB: breakdown.denseMB + breakdown.cpuOnlyMB, cpuOnlyMB: 0 }
          : breakdown)
        : null

      if (isMoe) {
        const plan = planMoeOffload({
          modelMB: sizeMB,
          blockCount: blocks,
          expertCount: Number(meta.expertCount) || 0,
          freeMB,
          totalMB,
          contextWindow: Number(s.contextWindow) || 0,
          extraMB,
          marginIncluded,
          ...(effectiveBreakdown ? { expertMB: effectiveBreakdown.expertMB, denseMB: effectiveBreakdown.denseMB, cpuOnlyMB: effectiveBreakdown.cpuOnlyMB } : {}),
        })
        if (!plan || (!plan.cpuMoe && !(plan.nCpuMoe > 0))) return false
        if (plan.cpuMoe) args.push('--cpu-moe')
        else args.push('--n-cpu-moe', String(plan.nCpuMoe))
        try { this.opts.log(`slot ${s.id} MoE 自动分层${extraMB > 0 ? `（附件预留 ${extraMB}MB）` : ''}：${plan.reason}`) } catch { /* ignore */ }
        return true
      }

      // Dense GGUF 统一分层运行池自动 -ngl 规划（扣除 cpuOnlyMB 避免把 NGM/PLE 表错算进显存）
      const warmBudgetMB = poolBudget && Number(poolBudget.warmEffectiveMB) > 0 ? Number(poolBudget.warmEffectiveMB) : 0
      const denseModelMB = effectiveBreakdown
        ? Math.max(sizeMB, (effectiveBreakdown.denseMB || 0) + (effectiveBreakdown.expertMB || 0) + (effectiveBreakdown.cpuOnlyMB || 0))
        : sizeMB
      const densePlan = planDenseOffload({
        modelMB: denseModelMB,
        cpuOnlyMB: effectiveBreakdown ? effectiveBreakdown.cpuOnlyMB : 0,
        blockCount: blocks,
        freeMB,
        totalMB,
        contextWindow: Number(s.contextWindow) || 0,
        extraMB,
        warmBudgetMB,
        marginIncluded,
      })
      if (!densePlan || densePlan.gpuLayers == null) return false
      const shouldTighten = (val) => {
        const curRaw = String(val || '').trim().toLowerCase()
        const curNum = Number(curRaw)
        return curRaw === 'auto' || curRaw === 'all' || !Number.isFinite(curNum) || curNum > densePlan.gpuLayers
      }
      let lastNgl = null
      for (let i = args.length - 1; i >= 0; i -= 1) {
        const t = String(args[i])
        if ((t === '-ngl' || t === '--n-gpu-layers') && i + 1 < args.length) {
          lastNgl = { kind: 'sep', idx: i + 1, val: args[i + 1] }
          break
        }
        if (t.startsWith('-ngl=') || t.startsWith('--n-gpu-layers=')) {
          const eqAt = t.indexOf('=')
          lastNgl = { kind: 'eq', idx: i, prefix: t.slice(0, eqAt), val: t.slice(eqAt + 1) }
          break
        }
        const m = /^-ngl(\d+|all|auto)$/i.exec(t)
        if (m) {
          lastNgl = { kind: 'attached', idx: i, val: m[1] }
          break
        }
      }
      if (lastNgl) {
        if (!shouldTighten(lastNgl.val)) return false
        if (lastNgl.kind === 'sep') args[lastNgl.idx] = String(densePlan.gpuLayers)
        else if (lastNgl.kind === 'eq') args[lastNgl.idx] = `${lastNgl.prefix}=${densePlan.gpuLayers}`
        else args[lastNgl.idx] = `-ngl${densePlan.gpuLayers}`
      } else {
        args.push('-ngl', String(densePlan.gpuLayers))
      }
      try { this.opts.log(`slot ${s.id} 统一池 Dense 自动分层${extraMB > 0 ? `（附件预留 ${extraMB}MB）` : ''}：${densePlan.reason}`) } catch { /* ignore */ }
      return true
    } catch (e) {
      try { this.opts.log(`slot ${s.id} MoE 自动分层失败（忽略）：${(e && e.message) || e}`) } catch { /* ignore */ }
      return false
    }
  }

  /* -------------------------------------------------- 全局 busy 计数（R-15） */

  beginBusy() { this.busyGlobal += 1; return this.busyGlobal }

  endBusy() { this.busyGlobal = Math.max(0, this.busyGlobal - 1); return this.busyGlobal }

  /* ------------------------------------- 1.9.135: request phase tracking (prefill / decode) */

  /**
   * Start tracking one forwarded request.
   * Streaming requests are "prefill" until the first content/reasoning/tool delta,
   * then "decode". Non-stream requests stay "working" (phase cannot be observed).
   */
  _activityStart(slot, streamMode, opts = {}) {
    const act = {
      startedAt: Date.now(),
      firstTokenAt: 0,
      tokens: 0,
      streamMode: !!streamMode,
      stage: opts && opts.loading ? 'loading' : (streamMode ? 'prefill' : 'working'),
      sniffing: false,
    }
    if (!(slot.activity instanceof Set)) slot.activity = new Set()
    slot.activity.add(act)
    return act
  }

  _activityEnd(slot, act) {
    if (act && slot.activity instanceof Set) slot.activity.delete(act)
  }

  /**
   * Transition a slot from router on-demand loading into prefill/working,
   * resetting startedAt so the prefill timer reflects pure prefill time.
   */
  _markSlotLoaded(slot) {
    if (!slot) return
    if (slot.routerKey && slot.routerModel) {
      const st = this._routers && this._routers.get(slot.routerKey)
      if (st) {
        if (!(st.modelStates instanceof Map)) st.modelStates = new Map()
        st.modelStates.set(slot.routerModel, 'loaded')
      }
    }
    if (!(slot.activity instanceof Set)) return
    const now = Date.now()
    for (const a of slot.activity) {
      if (a && a.stage === 'loading') {
        a.stage = a.streamMode ? 'prefill' : 'working'
        a.startedAt = now
      }
    }
  }

  /**
   * Lightweight non-fatal /v1/models poller while a router request waits for an
   * unloaded model to finish loading. Never increments probeFailures or kills router.
   */
  _watchRouterLoad(slot, act) {
    if (!slot || !act || !slot.routerKey || !slot.routerModel) return
    const key = slot.routerKey
    const modelId = slot.routerModel
    const st = this._routers && this._routers.get(key)
    const port = st ? Number(st.port) : 0
    if (!(port > 0)) return
    let stopped = false
    const stop = () => { stopped = true }
    const poll = async () => {
      if (stopped || this.disposed || act.stage !== 'loading' || !(slot.activity instanceof Set) || !slot.activity.has(act)) {
        stop(); return
      }
      const curSt = this._routers && this._routers.get(key)
      if (!curSt || !curSt.ready || !curSt.proc || Number(curSt.port) !== port) {
        stop(); return
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(1000) })
        if (r.ok) {
          const j = await r.json().catch(() => null)
          const list = j && Array.isArray(j.data) ? j.data : []
          const hit = list.find((m) => String((m && m.id) || '') === modelId)
          if (hit) {
            const raw = (hit.status && (hit.status.value || hit.status)) || ''
            const v = String(raw).toLowerCase()
            if (v === 'loaded') {
              this._markSlotLoaded(slot)
              stop(); return
            }
            if (v === 'loading' && curSt.modelStates instanceof Map) {
              curSt.modelStates.set(modelId, 'loading')
            }
          }
        }
      } catch { /* non-fatal: keep watching until loaded or request ends */ }
      if (!stopped && !this.disposed && act.stage === 'loading' && slot.activity instanceof Set && slot.activity.has(act)) {
        const t = setTimeout(poll, 400)
        if (typeof t.unref === 'function') t.unref()
      }
    }
    const t = setTimeout(poll, 150)
    if (typeof t.unref === 'function') t.unref()
  }

  /** Tap the upstream response stream (alongside pipe) and count SSE content tokens. */
  _sniffActivity(up, act, slot) {
    if (!act || act.sniffing) return
    act.sniffing = true
    let buf = ''
    const onData = (chunk) => {
      try {
        buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        if (buf.length > 262144) buf = buf.slice(-65536)
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          let obj
          try { obj = JSON.parse(data) } catch { continue }
          if (act.stage === 'loading') {
            if (slot) this._markSlotLoaded(slot)
            else { act.stage = act.streamMode ? 'prefill' : 'working'; act.startedAt = Date.now() }
          }
          const ch = Array.isArray(obj.choices) ? obj.choices[0] : null
          if (!ch) continue
          const d = (ch.delta && typeof ch.delta === 'object') ? ch.delta : (ch.message || {})
          const hasReasoning = (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0)
            || (typeof d.reasoning === 'string' && d.reasoning.length > 0)
          const hasTool = Array.isArray(d.tool_calls) && d.tool_calls.length > 0
          const hasContent = (typeof d.content === 'string' && d.content.length > 0)
            || (typeof ch.text === 'string' && ch.text.length > 0)
            || hasTool
          if (!hasReasoning && !hasContent) continue
          if (hasContent) {
            if (act.stage !== 'decode') {
              act.stage = 'decode'
              if (!act.firstTokenAt) act.firstTokenAt = Date.now()
            }
          } else if (act.stage !== 'decode' && act.stage !== 'thinking') {
            act.stage = 'thinking'
            if (!act.firstTokenAt) act.firstTokenAt = Date.now()
          }
          act.tokens += 1
        }
      } catch { /* sniffing must never break forwarding */ }
    }
    up.on('data', onData)
    up.on('close', () => { try { up.off('data', onData) } catch { /* ignore */ } })
  }

  /** Derive { phase, phaseMs, tps, tokens } for status() from a slot's active requests. */
  _phaseOf(slot, now = Date.now()) {
    const acts = slot && slot.activity instanceof Set ? [...slot.activity] : []
    if (!acts.length) return { phase: null, phaseMs: 0, tps: 0, tokens: 0 }
    let decodeTokens = 0
    let decodeFirstAt = 0
    let thinkTokens = 0
    let thinkFirstAt = 0
    let prefillAt = 0
    let loadingAt = 0
    let workingAt = 0
    let decoding = false
    let thinking = false
    let prefilling = false
    let loading = false
    for (const a of acts) {
      if (a.stage === 'decode') {
        decoding = true
        decodeTokens += a.tokens
        const t = a.firstTokenAt || a.startedAt
        if (!decodeFirstAt || t < decodeFirstAt) decodeFirstAt = t
      } else if (a.stage === 'thinking') {
        thinking = true
        thinkTokens += a.tokens
        const t = a.firstTokenAt || a.startedAt
        if (!thinkFirstAt || t < thinkFirstAt) thinkFirstAt = t
      } else if (a.stage === 'prefill') {
        prefilling = true
        if (!prefillAt || a.startedAt < prefillAt) prefillAt = a.startedAt
      } else if (a.stage === 'loading') {
        loading = true
        if (!loadingAt || a.startedAt < loadingAt) loadingAt = a.startedAt
      } else if (!workingAt || a.startedAt < workingAt) {
        workingAt = a.startedAt
      }
    }
    if (decoding && decodeFirstAt) {
      const ms = Math.max(1, now - decodeFirstAt)
      const sec = Math.max(0.2, ms / 1000)
      const tps = decodeTokens > 1 ? Math.round(((decodeTokens - 1) / sec) * 10) / 10 : 0
      return { phase: 'decode', phaseMs: ms, tps, tokens: decodeTokens }
    }
    if (thinking && thinkFirstAt) {
      const ms = Math.max(1, now - thinkFirstAt)
      const sec = Math.max(0.2, ms / 1000)
      const tps = thinkTokens > 1 ? Math.round(((thinkTokens - 1) / sec) * 10) / 10 : 0
      return { phase: 'thinking', phaseMs: ms, tps, tokens: thinkTokens }
    }
    if (prefilling && prefillAt) {
      return { phase: 'prefill', phaseMs: Math.max(0, now - prefillAt), tps: 0, tokens: 0 }
    }
    if (loading && loadingAt) {
      return { phase: 'loading', phaseMs: Math.max(0, now - loadingAt), tps: 0, tokens: 0 }
    }
    if (workingAt) {
      return { phase: 'working', phaseMs: Math.max(0, now - workingAt), tps: 0, tokens: 0 }
    }
    return { phase: null, phaseMs: 0, tps: 0, tokens: 0 }
  }

  /* ------------------------------------------------------ 对外状态 */

  /**
   * 1.8.0：这个槽位要不要收集设备日志。
   * 只有 llama.cpp 后端会在 stderr 里报 device（Vulkan0/CUDA0…）；FLM 不报，接了也没用。
   * `captureDeviceOutput:false` 可整体关掉（排查「输出会不会拖慢启动」时用）。
   */
  _captureDeviceOutput(s) {
    if (this.opts.captureDeviceOutput === false) return false
    return typeof (s && s.backend) === 'string' && s.backend.startsWith('llamacpp')
  }

  /**
   * 1.8.0：从本次启动的 stderr 尾巴里解析「实际落卡」。
   * 解析函数由 index.js 注入（lib/devices.mjs 的 parseDeviceEvidence），这里只做缓存与失败隔离：
   * 解析是纯函数，按尾巴版本号缓存，status() 每 3 秒轮询不会重复算。
   *
   * 1.9.44 修 AD-1：**router 承载的槽位也要能核验落卡**。
   *
   * 旧实现第一行就要求 `s.proc`，但 router 槽位**没有自己的进程**——
   * `ensure()` 的 router 分支只设置 port/ready/routerKey（见 ~L736-750），
   * 真正的进程挂在共享的 `state.proc` 上。
   *
   * 于是在 router 模式下（而 `_routerKeyFor` 让**所有** llamacpp* 槽位都走 router）：
   *   `_deviceOf()` 恒返回 null → `status().slots[i].device === null`
   *   → `lib/probe.mjs` 的 `slots.filter(s => s.ready && s.device)` 永远为空
   *   → 自检永久显示「已绑定 CUDA0；启动推理后会核验实际落卡」，
   *     一个**永远无法兑现的承诺**。
   *
   * 后果很隐蔽：模型若静默跑在 CPU 上，健康检查也不会变红。
   *
   * 现在：有 routerKey 时改用该 router 的 `state.tail`，缓存版本号也取 router 的。
   */
  /**
   * 1.9.73（修 P1-2）：从 router 的汇总日志里判断「证据能不能归到本槽位」。
   *
   * 背景：router 给每个按需加载的模型起**一个子进程**，日志行带子进程 pid 前缀：
   *     [11146] 0.00.405.225 I llama_prepare_model_devices: using device CUDA0 (Tesla T10) ...
   * 而插件把整份汇总文本对**每个槽位**都解析一遍，于是：
   *   · 一个 `offloaded 0/N`、实际跑在 CPU 上的模型，会被同组另一个模型的
   *     `33/33` 洗成 `onGpu=true` → 自检永远不会红（AD-1 只修了一半）。
   *
   * 判定规则（保守优先，绝不编造结论）：
   *   1) 汇总文本里只出现过**一个**子进程 pid → 这份证据必然属于它 → 可归因；
   *   2) 出现过多个 pid → 只有能从日志里读到「段名 ↔ pid」时才能归因；
   *   3) 归不了因 → `ambiguous`，调用方**不给 onGpu 的肯定结论**，
   *      宁可让自检显示「证据不足」，也不要拿别人的成绩单冒充自己的。
   *
   * @returns {{text: string, ambiguous: boolean, pids: number[]}}
   */
  _evidenceForSlot(s, raw) {
    const text = String(raw || '')
    if (!text) return { text: '', ambiguous: false, pids: [] }
    const lines = text.split(/\r?\n/).filter(Boolean)
    const pids = new Set()
    for (const ln of lines) {
      const m = /^\s*\[([0-9]+)\]/.exec(ln)
      if (m) pids.add(Number(m[1]))
    }
    // 只有一个子进程：证据天然归属明确
    if (pids.size <= 1) return { text, ambiguous: false, pids: [...pids] }
    // 多个子进程：尝试按「段名 → pid」归因
    const slotKey = String(s.routerModel || s.alias || s.id || '').trim()
    const mapping = this._routerChildPids()
    const child = slotKey ? mapping.get(slotKey) : null
    /**
     * 归不了因 → **返回空文本 + ambiguous**，绝不把整份汇总当成自己的证据。
     * （旧版这里返回了整份 text 只加个标记，调用方一旦忽略标记就会拿到
     *    「最后一条 offloaded 是谁的就算谁的」这种假结论——正是 P1-2 本身。）
     */
    if (!child) return { text: '', ambiguous: true, pids: [...pids] }
    return {
      text: lines.filter((ln) => {
        const m = /^\s*\[([0-9]+)\]/.exec(ln)
        return m && Number(m[1]) === Number(child)
      }).join('\n'),
      ambiguous: false,
      pids: [...pids],
    }
  }

  /**
   * 1.9.73：从 router 日志解析「INI 段名 → 子进程 pid」。
   *
   * llama.cpp router 起子进程时会打印（不同构建措辞不同，两种都收）：
   *     spawning server instance with name=translate on port=11146
   *     ... name=xxx ... pid=yyy
   * 读不到就返回空 Map（调用方据此走「无法归因」的保守分支）。
   *
   * @returns {Map<string, number>}
   */
  _routerChildPids() {
    const map = new Map()
    for (const st of this._routers.values()) {
      const text = [Array.isArray(st.events) ? st.events.join('\n') : '', String(st.tail || '')].join('\n')
      for (const ln of text.split(/\r?\n/)) {
        const mB = /name=([A-Za-z0-9_.\-]+)[^\n]*pid=([0-9]+)/.exec(ln)
        if (mB && mB[1] && mB[2]) { map.set(mB[1], Number(mB[2])); continue }
      }
    }
    return map
  }

  _deviceOf(s) {
    if (!s || typeof this.opts.parseEvidence !== 'function') return null
    const router = s.routerKey ? this._routers.get(s.routerKey) : null
    // router 承载：证据来自共享 router 进程（AD-1 / AD-2）
    if (router) {
      /**
       * 1.9.102 修：**没加载过的槽位不该有落卡证据**。
       *
       * router 的日志是所有子进程共用的；_evidenceForSlot 在「同组只有一个
       * 子进程」时判定归属明确 —— 但那个子进程未必是**本槽位**的。实测：只有
       * chat 加载时，四个未加载的槽位都拿到了 chat 的 offloaded 41/41 · CUDA0。
       *
       * 证据只在模型加载那一刻产生，而 s.ready 正是「本槽位加载过」的标记；
       * 没 ready 就没有本槽位的证据，返回 null（自检由此显示「证据不足」，
       * 而不是拿别人的成绩单冒充自己的）。
       */
      if (!s.ready) return null
      /**
       * 优先用 `evidenceLines`（专门累积的落卡行），而不是 8000 字符的 tail。
       *
       * 原因见 `_captureRouterOutput`：router 按需起子进程加载模型，
       * 卸载证据只在加载那一刻出现一次，随后就被请求日志从 tail 里挤掉。
       * 实测：只用 tail 时 `device` 会从「有证据」退化成全空。
       */
      /**
       * 1.9.73 修 P1-2：**证据要按槽位归属，不能整份 router 日志一起解析**。
       *
       * 事故现场（现网实测）：router 下 4 个槽位的 `device` 对象**逐字相同**
       * （1 个 distinct / 4 个槽位），因为 `_captureRouterOutput` 把证据行累积在
       * **共享的 router state** 上，而这里对每个槽位都解析**同一份**汇总文本。
       *
       * 后果：一个 `offloaded 0/N`、实际跑在 CPU 上的模型，会被同组另一个模型的
       * `33/33` 洗成 `onGpu=true` —— 自检因此**永远不会红**。
       * AD-1 只修了「router 槽位拿不到 device」，没修「拿到了但不是自己的」。
       *
       * 修法：llama.cpp 的 router 给每个模型起一个**子进程**，每段证据行都带
       * `[<pid>]` 前缀。用本槽位对应的那个子进程 pid 过滤，只解析自己的行；
       * 拿不到 pid 归属时**不给结论**（返回 null，让自检显示「证据不足」），
       * 而不是拿别人的成绩单冒充自己的。
       */
      const raw = Array.isArray(router.evidenceLines) && router.evidenceLines.length
        ? router.evidenceLines.join('\n')
        : String(router.tail || '')
      if (!raw) return null
      const ver = Array.isArray(router.evidenceLines) && router.evidenceLines.length
        ? Number(router.evidenceVer) || 0
        : Number(router.tailVer) || 0
      const attributed = this._evidenceForSlot(s, raw)
      /**
       * 归不了因（同组有多个子进程、又读不到「段名 ↔ pid」）时**不给肯定结论**：
       * 返回一个明确标注 `ambiguous` 的中性对象，而不是整份汇总解析出来的
       * 假阳性 onGpu=true。面板/自检看到 ambiguous 就知道「这份证据不能算数」。
       */
      if (!attributed.text) {
        s.deviceCache = attributed.ambiguous
          ? { backend: '', deviceId: '', deviceName: '', onGpu: null, offloaded: null, total: null, evidence: [], ambiguous: true, reason: '同组多个子进程，读不到段名↔pid 归属' }
          : null
        s.deviceCacheVer = ver
        return s.deviceCache
      }
      if (s.deviceCacheVer === ver && s.deviceCache) return s.deviceCache
      try {
        s.deviceCache = this.opts.parseEvidence(attributed.text)
        if (attributed.ambiguous && s.deviceCache) s.deviceCache.ambiguous = true
      } catch { s.deviceCache = null }
      s.deviceCacheVer = ver
      return s.deviceCache
    }
    // 单进程：行为与 1.9.43 一致
    if (!s.proc || !s.outputTail) return null
    if (s.deviceCacheVer === s.deviceTailVer) return s.deviceCache
    try { s.deviceCache = this.opts.parseEvidence(s.outputTail) } catch { s.deviceCache = null }
    s.deviceCacheVer = s.deviceTailVer
    return s.deviceCache
  }

  status() {
    const out = []
    /**
     * 1.9.33: procAlive 实时判定进程是否还活着。
     *
     * 实测故障(对端 192.168.1.3, 用户截图佐证):
     *   nvidia-smi 只有 2 个 llama-server, PID 17728 / 19000
     *   面板显示 3 个模型「已就绪 pid 36984」, 而 36984 已经不存在了
     *
     * 用户原话:「模型实际都挂掉好久了, 但插件面板依旧显示推理就绪」
     *
     * 根因: ready 取槽位上的缓存字段, 只有 _clearRouterSlots() 会清它,
     * 而那只挂在 router 的 exit 回调上。进程被外部杀掉时回调可能没跑,
     * 缓存就一直是 true。所以不再信缓存, 每次问进程本身。
     */
    const procAlive = (p) => !!(p && p.exitCode == null && p.killed !== true)
    for (const s of this.slots.values()) {
      // 1.9.20：router 槽位没有自己的进程/端口，真实承载者是共享的 router 进程
      const router = s.routerKey ? this._routers.get(s.routerKey) : null
      /**
       * 1.9.78：外部托管（Strata）也没有 s.proc。
       * 「活着」的唯一证据是：本插件起过它、它当时给的端口还在、且没有被 _kill 清掉。
       * 不在这里主动去问 Strata（一次 status 轮询就起一个 Python 进程，太贵）。
       *
       * 1.9.79：服务真的死掉时由 _forward 的连接级错误兜底 —— 那条路径会写
       * lastError 并 _kill 槽位，下一次请求重新 external.start()。所以这里不做
       * 主动探测也不会「永远显示就绪、永远 502」；代价是坏消息最多晚一次请求到达。
       */
      const externalAlive = s.externalOwned === true && s.ready === true && Number(s.port) > 0
      /**
       * 1.9.79 修：`reusePort` 接管的服务也是「没有 s.proc」的一种。
       * 它走 ensure() 的接管分支后 s.ready=true / s.external=true / s.proc=null，
       * 而这个三元只认 externalOwned —— 于是这类槽位在面板/自检里**恒报未运行、
       * 未就绪、端口 0**，可每次请求其实都成功。这是 1.9.33 那类谎报的反向版本：
       * 界面说没跑，实际在跑。判据与 externalOwned 并列即可。
       */
      const adoptedAlive = s.external === true && s.externalOwned !== true && s.ready === true && Number(s.port) > 0
      /**
       * 1.9.102 修：**router 槽位的「运行中」不能只看 router 进程活着**。
       *
       * router 是同一族所有 llamacpp* 模型共用的**一个**进程，它活着只说明
       * 「可以按需加载」，不说明这个模型的子进程在跑。旧实现让同一 router 下
       * 所有槽位都报 running=true —— 本机实测（2026-12-07）：只有 chat 加载了，
       * translate / memory / organize / vision 四个未加载的槽位同样显示
       * 「进程运行中 / 加载中」，还从 chat 的子进程日志里解析出「实际落卡 CUDA0」。
       *
       * 用户看到的是「我没加载的模型在跑」；更有害的是 lib/agent-tools.mjs
       * 选 role 时给 running 加 8 分，会优先挑中一个**没加载**的模型去冷启动。
       *
       * 现在：router 槽位的 running 与 ready 同源（s.ready = 本槽位已通过
       * ensure 在 router 里加载过）。正在加载的槽位由 starting 单独表达。
       */
      /**
       * 1.9.104：router 槽位的运行状态以**探测到的真实加载状态**为准。
       *
       * s.ready 只是「ensure 成功过」的缓存：引擎起来 ≠ 模型加载了；模型被 llama.cpp
       * 空闲清理或 LRU 卸掉，插件原先完全不知道 —— 界面一直绿着，直到用户真发请求
       * 撞上 502 或几十秒冷启动。现在 probe 来自 router 的 /v1/models（见 _probeRouters）：
       *   loaded    → 真的能服务，绿
       *   loading   → 正在加载，黄
       *   unloaded  → 引擎在、这个模型没加载，灰（下次请求会懒加载）
       *   unknown   → 还没探测过（刚启动的瞬间），退回 s.ready 保持旧行为
       */
      const sectionKey = String(s.routerModel || '')
      const probe = router && router.modelStates
        ? (router.modelStates.get(sectionKey) || 'unknown')
        : 'unknown'
      const procOk = router ? procAlive(router.proc) : false
      const alive = router
        ? (procOk && (probe === 'unknown' ? !!s.ready : probe === 'loaded'))
        : (s.externalOwned ? externalAlive : (adoptedAlive || procAlive(s.proc)))
      const readyNow = alive
      const loadStateNow = router ? probe : (alive ? 'loaded' : 'unloaded')
      const loadingNow = !!s.starting || loadStateNow === 'loading'
      if (loadingNow) {
        if (!s.loadingStartedAt) s.loadingStartedAt = s.startingAt || Date.now()
      } else if (s.loadingStartedAt) {
        s.loadingStartedAt = 0
      }
      const loadingMs = loadingNow && s.loadingStartedAt ? Math.max(0, Date.now() - s.loadingStartedAt) : 0
      out.push({
        id: s.id,
        alias: String(s.alias || ''),
        model: s.model,
        backend: s.backend || 'flm',
        enabled: s.enabled !== false,
        embed: s.embed === true,
        mmproj: s.mmproj || '',
        cpuOnly: s.cpuOnly === true,
        starting: !!s.starting,
        running: alive,
        ready: readyNow,
        /**
         * 1.9.104：真实加载状态（前端据此画灯，别再只看 ready 缓存）。
         * 单进程 / 外部托管没有「引擎管多个模型」这回事，进程活着就是 loaded。
         */
        loadState: loadStateNow,
        loaded: router ? (probe === 'loaded') : alive,
        /** 这个状态是什么时候问出来的（0 = 还没探测过，正用缓存兜底） */
        probedAt: router ? (Number(router.probedAt) || 0) : Date.now(),
        port: alive ? s.port : 0,
        pid: readyNow && !s.externalOwned
          ? (s.proc ? s.proc.pid : (router && router.proc ? router.proc.pid : null))
          : null,
        busy: s.busy,
        // 1.9.135: { phase: 'prefill'|'thinking'|'decode'|'working'|null, phaseMs, tps, tokens }
        ...this._phaseOf(s),
        loadingMs,
        starts: s.starts,
        /** 1.9.82：上次冷启动耗时（ms）。面板据此提示「回收后预计要等多久」 */
        loadMs: Number(s.loadMs) || 0,
        // 接管来的外部进程：不归我们管，也不会被空闲驱逐
        external: !!s.external,
        // 1.9.78：由本插件拉起的外部托管服务（Strata）——会被空闲回收，停止时真停
        externalOwned: s.externalOwned === true,
        // 1.9.20：点明这个槽位由共享 router 承载，面板要据此显示「共享进程」
        via: s.externalOwned ? 'external' : (router ? 'router' : 'process'),
        routerModel: s.routerModel || null,
        // 1.8.0：实际落卡证据（从 llama.cpp stderr 解析；启动中/未就绪通常为 null）
        device: this._deviceOf(s),
        /**
         * 1.9.76：**能力快照**（用途 + 实际能做的任务）。
         *
         * 为什么放进 status：面板「运行状态」那一行要显示用途，而它读的是
         * runtime.slots；capabilitySnapshot 读的是配置。同一个东西在两处推导
         * 早晚会漂。这里给运行态也带上推导结果，两边共用 model-tasks.mjs。
         *
         * `role` 是面板上的那一格（= 历史调用名，不能改）；`capabilities` 是
         * 它实际能做的任务（可以比 role 多，例如 omni 模型 role=translate 但
         * 还能 ocr/transcribe）。
         */
        role: String(s.role || ''),
        capabilities: capabilitiesOfSlot(s).tasks,
        /**
         * 1.9.30：最近一次上游请求失败（成功即为 null）。
         * 形状 `{ status: number, message: string, at: number }`。
         * 纯新增字段，不改动既有结构：老前端忽略它，新前端拿它标「加载失败」。
         */
        lastError: s.lastError || null,
        /**
         * 1.9.70：**常驻开关**（纯配置意图，不是「已加载」的证据）。
         *
         * 面板「运行状态」行尾的按钮读它；别拿它推断 ready/running——
         * 同一个槽位可以 keepLoaded=true 但进程根本没起来（等下一次请求）。
         * 老前端忽略这个字段即可，与上面的 lastError 同性质。
         */
        keepLoaded: s.keepLoaded === true
      })
    }
    return {
      front: this.frontURL,
      listening: !!this._listening,
      /**
       * 1.9.77 修 G0：双栈后把两套地址一起报出去。
       *
       * `loopback` 给同机插件用（断网/换网段/开热点都不受影响），
       * `lan` 给别的机器用。只绑 loopback 时两者相同。
       * 旧字段 `front` 的语义保持不变，不动它以免打断既有消费方。
       */
      fronts: this.frontURLs,
      jobObject: !!this.job,
      /**
       * 1.9.73：**jobAssigns = 真正成功 assign 过多少次**。
       *
       * 原来的判据是 `jobObject: !!this.job`——只要 Job 对象建成功就报 ok，
       * 于是「建了 Job 但一个子进程都没 assign」这种情况也会显示
       * 「已启用：DSH 退出时内核会连带终止整棵推理进程树」，一个无法兑现的承诺。
       * 自检（lib/probe.mjs）现在优先看这个计数。
       */
      jobAssigns: Number(this.jobAssigns) || 0,
      slots: out,
      busyGlobal: this.busyGlobal, switching: this.switching,
      // 1.9.20：router 概要（前端多模型卡片用它显示「一个进程管 N 个模型」）
      routers: this.routerStatus(),
      runtimeEnabled: !this.disposed && !this.paused && !this.opts.paused && this.opts.runtimeEnabled !== false
    }
  }

  /** 审计 §3：health / 面板用的一页安全快照（不改变任何状态） */
  securityInfo() {
    const bindHost = String(this.opts.bindHost || '127.0.0.1')
    const port = this._actualPort()
    const addrs = this.servers.map((s) => {
      try { return String(s.address().address) } catch { return '' }
    }).filter(Boolean)
    return {
      bindHost,
      port,
      /**
       * 1.9.77 修 G0：实际在听哪些地址。
       * 绑 LAN IP 时这里是 ['192.168.x.x','127.0.0.1']——面板/诊断可以据此
       * 直接判断「双栈是否真的起来了」，不用去猜。
       */
      listenAddrs: addrs,
      dualStack: addrs.length > 1,
      lanOpen: this._lanOpen(),
      allowedOrigins: this._configuredOrigins()
    }
  }

  /* ------------------------------------------------------ 来源策略 */

  _lanOpen() {
    return !isLoopbackHost(this.opts.bindHost || '127.0.0.1')
  }

  _strictHost() {
    const v = this.opts.strictHost
    if (v === true) return true
    if (v === false) return false
    // 审计 PA-02：绑到非 loopback 时默认开启 Host 严格校验（旧实现此时直接短路）
    return this._lanOpen()
  }

  /** 本机所有可用来访问自己服务的名字：loopback + 网卡地址 + hostname */
  _localNames() {
    const now = Date.now()
    if (this._namesCache && now - this._namesAt < 30000) return this._namesCache
    const set = new Set(['127.0.0.1', 'localhost', '::1'])
    try {
      const hn = String(os.hostname() || '').toLowerCase().replace(/\.$/, '')
      if (hn) {
        set.add(hn)
        set.add(hn.split('.')[0])     // Windows 短名（NetBIOS）也常被用来访问本机
      }
    } catch { /* ignore */ }
    try {
      const nets = os.networkInterfaces()
      for (const list of Object.values(nets || {})) {
        for (const ni of list || []) {
          if (!ni || !ni.address) continue
          const addr = stripBrackets(String(ni.address)).toLowerCase()
          set.add(addr)
          if (addr.startsWith('::ffff:')) set.add(addr.slice(7))
        }
      }
    } catch { /* ignore */ }
    const bind = String(this.opts.bindHost || '').toLowerCase()
    if (bind && !isLoopbackHost(bind)) set.add(stripBrackets(bind))
    this._namesCache = set
    this._namesAt = now
    return set
  }

  _configuredOrigins() {
    const fn = this.opts.allowedOrigins
    if (typeof fn !== 'function') return []
    let list = []
    try { list = fn() || [] } catch (e) {
      try { this.opts.log(`allowedOrigins() 抛错：${(e && e.message) || e}`) } catch { /* ignore */ }
      return []
    }
    if (!Array.isArray(list)) return []
    const out = []
    for (const raw of list) {
      const norm = normalizeOrigin(raw)
      if (norm && !out.includes(norm)) out.push(norm)
    }
    return out
  }

  /**
   * 审计 R-01/PA-02：CORS 只对白名单 origin 生效，绝不反射任意 Origin。
   * 白名单 = 配置白名单 ∪ 本机 loopback 页面（任意端口，旧语义）∪ LAN 模式下本机网卡/hostname。
   */
  _isOriginAllowed(origin) {
    const norm = normalizeOrigin(origin)
    if (!norm) return false
    let host = ''
    try { host = stripBrackets(new URL(norm).hostname).toLowerCase().replace(/\.$/, '') } catch { return false }
    if (isLoopbackHost(host)) return true
    if (this._configuredOrigins().includes(norm)) return true
    if (this._lanOpen() && this._localNames().has(host)) return true
    return false
  }

  _hostAllowed(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/\.$/, '')
    if (!h) return false
    if (isLoopbackHost(h)) return true
    if (!this._strictHost()) return this._lanOpen()   // 旧语义：绑 LAN 时宽松（显式 strictHost:false 的逃生门）
    return this._localNames().has(h)
  }

  /* -------------------------------------------------- router 模式（1.9.20） */

  /**
   * 一个 backend 是否该走 router。
   *
   * 只有 llama.cpp 系有这能力（--models-preset / --models-max）。
   * flm（FastFlowLM）与 amd-hybrid（OGA）必须保持单进程：
   *   flm 只支持 `serve <model_tag>`，一次一个模型，没有目录/预设模式。
   */
  _routerKeyFor(backend) {
    const b = String(backend || '')
    if (!b.startsWith('llamacpp')) return null
    // 同一种后端共享一个 router（cuda / vulkan / rocm 各自一个进程：
    // 它们的 exe 不同，混在一个 router 里跑不了）
    return b
  }

  /** 当前所有走 router 的槽位，按 routerKey 分组 */
  _routerGroups() {
    const groups = new Map()
    for (const s of this.slots.values()) {
      if (s.enabled === false) continue
      const key = this._routerKeyFor(s.backend)
      if (!key) continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(s)
    }
    return groups
  }

  /**
   * 确保某个 router 已就绪（必要时生成 INI 并拉起进程）。
   *
   * @param {string} key       routerKey（= backend id）
   * @param {object} opts
   * @param {number} opts.generation  调用方观察到的那一代（防竞态）
   * @returns {Promise<{port:number, presetFile:string, sections:Array}>}
   */
  async _ensureRouter(key, { generation, internal = false, excludeSlotId = '' } = {}) {
    /**
     * 1.9.28 修的 bug：这里原来调的是 `_assertAvailable()`——**不带 internal**。
     *
     * 后果是一整条「同时加载多个模型」的路径必然失败：
     *
     *   前端点「启动推理」→ inference.switchBackend() 包在 withExclusive 里
     *   → this.switching = true
     *   → switchBackend 内部 `for (slot of project(next)) await ensure(slot.id, {internal:true})`
     *   → ensure() 的 _assertAvailable({internal:true}) 正常放行（L552 豁免）
     *   → 但进到 _ensureRouter() 又调了一次不带 internal 的 _assertAvailable()
     *   → 这次 `this.switching` 为 true，直接 throw 503 'runtime switching'
     *
     * 单模型（flm / OGA）不走 router，所以从没暴露；llama.cpp 一旦有槽位
     * 就走 router，**只要在 exclusive 事务里启动就必炸**。用户看到的
     * 「同时加载多个模型时报操作未完成 runtime switching」就是这个根因。
     *
     * 修法有两条路：
     *   (a) 把 internal 一层层手动透传 —— 容易漏，将来再加一层又会踩；
     *   (b) 直接复用 _assertAvailable 已有的 AsyncLocalStorage 判定 ——
     *       它本来就是为「exclusive 事务内部豁免」设计的。
     *
     * 这里用 (b)：传 `internal: true` 让 _assertAvailable 去查
     * `_exclusiveContext.getStore()?.active`，语义和 ensure() 完全一致。
     * 不在事务里时 getStore() 为 undefined，仍然正常拦截，不会放松外部约束。
     */
    this._assertAvailable({ internal: true })
    const slots = (this._routerGroups().get(key) || [])
    if (!slots.length) throw statusError(503, `router ${key} 没有可用槽位`)
    if (!this.opts.presetForRouter) throw statusError(503, 'router 模式未配置 preset 生成器')

    // 生成 / 更新 INI。模型增删后 INI 会变，此时必须重启 router 才生效。
    const built = this.opts.presetForRouter(key, slots)
    if (!built || !built.presetFile) throw statusError(503, 'router manifest 生成失败')

    let r = this._routers.get(key)
    /**
     * 1.9.30：**router 进程死了必须能重建**，不能因为 `ready` 缓存看着像活的就跳过。
     *
     * 实测故障（对端 192.168.1.3，2026-11-04）：
     *   - 4 个模型全部返回 `502 connect ECONNREFUSED 127.0.0.1:2564`
     *   - 对端 `Get-Process llama-server` → **一个都没有**
     *   - 但 `/v1/models` 仍正常返回模型清单，面板也显示正常
     *
     * 也就是说：真实进程全没了，所有对外表象却都在骗人，用户只能靠实际调用
     * 撞 502 才发现。根因是 router 的 exit 回调只把 `state.ready=false`，
     * **没有清掉挂在它上面的槽位 `ready`**，于是 `ensure()` 在槽位层面直接短路。
     */
    if (r && r.ready) {
      const procAlive = !!(r.proc && r.proc.exitCode == null && r.proc.killed !== true)
      if (!procAlive) {
        this.opts.log(`router ${key} 进程已不在（exitCode=${r.proc ? r.proc.exitCode : 'null'}），重建`)
        this._killRouter(key, { excludeSlotId })
        this._clearRouterSlots(key, excludeSlotId)
        r = null
      }
    }
    if (r && r.ready && r.presetSignature === built.signature) return r
    // 已有进程但清单变了：先等兄弟槽位排空，再停旧的起新的（router 不支持热加模型）
    if (r && r.ready && r.presetSignature !== built.signature) {
      const siblingBusy = () => {
        for (const sl of this.slots.values()) {
          if (sl && sl.routerKey === key && sl.id !== excludeSlotId && Number(sl.busy) > 0) return true
        }
        return false
      }
      if (siblingBusy()) {
        const drainWaitMs = Math.max(0, Number(this.opts.routerDrainWaitMs) || 3000)
        const deadline = Date.now() + drainWaitMs
        while (siblingBusy() && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 150))
        }
        if (siblingBusy() && !internal) {
          throw statusError(409, '共享 router 上有其他模型正在推理，请稍后重试')
        }
      }
      this._assertAvailable({ internal: true })
      if (this._routers.get(key) !== r) {
        return this._ensureRouter(key, { generation, internal, excludeSlotId })
      }
      this.opts.log(`router ${key} 模型清单变化，重启以生效`)
      this._killRouter(key, { expect: r, excludeSlotId, plannedRestart: true })
      r = null
    }
    if (r && r.starting) {
      /**
       * 第三轮 runtime：router 正在启动时模型清单又变了（如用户在启动期新增槽位 C）。
       * 若签名未变则直接复用进行中的 starting（避免并发等待者把失败的启动串行重放 N 次）；
       * 仅当签名确实变了才等旧启动结束再按新签名重建。
       */
      if (r.presetSignature === built.signature) return r.starting
      try { await r.starting } catch { /* 签名已变更，按新清单重试 */ }
      return this._ensureRouter(key, { generation, internal, excludeSlotId })
    }

    const state = { key, port: 0, proc: null, ready: false, starting: null, generation: (r && Number(r.generation)) || 0, slots: new Set(), presetSignature: '' }
    state.presetSignature = built.signature
    this._routers.set(key, state)
    const gen = ++state.generation
    const starting = Promise.resolve().then(async () => {
      if (this.disposed) throw this._disposedError()
      if (this._routers.get(key) !== state || state.generation !== gen) throw statusError(503, 'router 启动被取代')
      const port = await freePort()
      if (this.disposed) throw this._disposedError()
      if (this._routers.get(key) !== state || state.generation !== gen) throw statusError(503, 'router 启动被取代')
      state.port = port
      const exe = (typeof this.opts.exeForSlot === 'function' ? this.opts.exeForSlot(slots[0]) : '') || slots[0].exePath || this.opts.exePath
      const args = this.opts.routerArgsFor
        ? this.opts.routerArgsFor(key, { presetFile: built.presetFile, port, slots })
        : ['--models-preset', built.presetFile, '--host', '127.0.0.1', '--port', String(port), '--models-max', String(DEFAULT_MODELS_MAX)]
      // 自定义参数不许把后端暴露到公网（与单进程路径同一条约束）
      for (let i = 0; i < args.length; i += 1) {
        const host = args[i] === '--host' ? args[i + 1] : (String(args[i]).startsWith('--host=') ? String(args[i]).slice(7) : null)
        if (host !== null && !isLoopbackHost(stripBrackets(host))) throw statusError(400, 'backend host must be loopback')
      }
      this.opts.log(`启动 router ${key} :${port}（${built.sections.length} 个模型，${path.basename(String(exe))}）`)
      const proc = spawn(exe, args, {
        windowsHide: true, detached: false,
        /**
         * 1.9.44 修 AD-2：router 的「实际落卡」证据打在 **stdout**，不是 stderr。
         *
         * 实测（CUDA b12100，LLAMA_ARG_LOG_VERBOSITY=4，同一台机器同一模型）：
         *   router 模式  → stdout 命中 6 条 `offloading/using device/model buffer`，stderr 0 条
         *   单进程模式  → stdout 0 条，stderr 命中 6 条
         *
         * 旧代码照抄了单进程的 `['ignore','ignore','pipe']`（只接 stderr），
         * 于是 router 下 `state.tail` 里永远没有证据行，
         * `parseDeviceEvidence()` 只能看到 `ggml_cuda_init: found 1 CUDA devices`，
         * onGpu 恒为 null —— **无法发现「offloaded 0/N，模型其实跑在 CPU 上」**。
         *
         * 两个流都接：router 的 stdout 有证据，stderr 有告警/错误，
         * 缺任何一个都会丢一半线索。
         */
        stdio: ['ignore', 'pipe', 'pipe'],
        /**
         * 1.9.73 修（审计里标的「router 子进程 env 丢失」）：
         * 这里原来是 `env: envForSlot(slots[0])` —— **把整个 env 替换成钩子的返回值**，
         * 于是 `opts.env`（插件级，如 FLM_MODEL_PATH）与 `slot.env`（用户按槽位配的）
         * 全部丢失，而单进程路径（_spawn）是 `{ ...process.env, ...opts.env, ...s.env, ...env }`。
         *
         * 实测确认：`slot.env = {MARKER:'1'}` 在 router 下**确实到不了子进程**
         * （用桩进程打印 env 验证：`marker: null`）。当前无功能影响——
         * 设备绑定走的是 `envForSlot`（那条路是好的），但这是「以后谁想用 env 传参
         * 就会踩」的坑，而且两边口径不一致本身就会在排查时误导人。
         *
         * 现在与 _spawn 完全一致：继承进程环境 + 插件级 env + 槽位 env + 钩子 env。
         * router 是**共享进程**，槽位级 env 只能取组内第一个槽位的（同名键冲突时
         * 无法按模型区分——这是 router 的固有限制，注释说明即可，不静默假装支持）。
         */
        env: { ...process.env, ...this.opts.env, ...sanitizeSlotEnv(slots[0].env || {}), ...(typeof this.opts.envForSlot === 'function' ? this.opts.envForSlot(slots[0]) : {}) },
        cwd: typeof this.opts.cwdForSlot === 'function' ? this.opts.cwdForSlot(slots[0]) : slots[0].cwd,
      })
      state.proc = proc
      /**
       * 1.9.73 修 P2：router 进程也要 assign 进 Job Object。
       *
       * 原来只有单进程路径（_spawn，L862）有 `this.job.assign`，router 路径漏了。
       * 实测结论（用 IsProcessInJob 查真实进程）：
       *   - router 进程**实际上是在 Job 里**的（因为它由 DSH 进程派生，默认继承父 Job）；
       *   - 所以「失去零残留保护」并不成立——之前那条 P1 结论过重，已降级。
       * 但显式 assign 仍然要做，理由有二：
       *   1) 继承依赖「DSH 自己就在 kill-on-close 的 Job 里」；宿主换成不走 Job 的
       *      启动方式时，继承就断了，而这里一漏就再没人兜底；
       *   2) 面板自检需要「到底 assign 过没有」这个可核验的事实（见 status().jobAssigned）。
       *
       * 注意：Windows 上把「已属于某个 Job」的进程 assign 到另一个 Job 会失败
       * （ERROR_ACCESS_DENIED）。这是**预期**情况，不能当错误——继承已经生效了。
       */
      if (this.job && proc.pid) {
        try {
          const ok = this.job.assign(proc.pid)
          this.jobAssigns = Number(this.jobAssigns) || 0
          if (ok !== false) this.jobAssigns += 1
        } catch (e) {
          try { this.opts.log(`router ${key} 加入 Job 失败（可忽略：通常表示已随父进程继承）：${(e && e.message) || e}`) } catch { /* ignore */ }
        }
      }
      state.presetSignature = built.signature
      state.presetFile = built.presetFile
      state.sections = built.sections
      proc.on('error', (e) => {
        try { this.opts.log(`router ${key} 进程错误：${(e && e.message) || e}`) } catch { /* ignore */ }
        if (this._routers.get(key) === state && state.proc === proc) {
          state.spawnError = e
          state.proc = null
          state.ready = false
          this._clearRouterSlots(key)
        }
      })
      proc.on('exit', (code) => {
        if (this._routers.get(key) === state && state.proc === proc) {
          state.ready = false
          state.proc = null
          this._routers.delete(key)
          /**
           * 1.9.30：退出时**必须同时清掉槽位的 ready/port**。
           *
           * 只把 `state.ready=false` 是不够的：槽位对象上缓存的 `ready=true`
           * 是 `ensure()` 的短路条件，不清它就会一直以为「还活着」，
           * 表现为模型列表正常、实际调用 502 ECONNREFUSED。
           */
          this._clearRouterSlots(key)
          /**
           * 1.9.33：**崩溃时把 stderr 尾部写进日志**（这是排查 502 的唯一线索）。
           *
           * 原来的问题：`state.tail` 只在「启动失败」的 `.catch()` 里落日志。
           * 如果 router 启动成功、跑一阵子后子进程才崩，exit 回调只写一行
           * 「已退出（code=1）」——**真正的失败原因（CUDA OOM / 模型加载失败 /
           * 显存不足）全在 tail 里，却被直接丢掉了**。
           *
           * 实测代价（对端 192.168.1.3）：502 反复出现，日志里除了两行
           * `slot main-llamacpp-cuda exited code=1` 之外什么都没有，
           * 只能靠人工去对端跑 nvidia-smi / 手工复现，来回好几轮。
           *
           * tail 本来就已经采集在内存里，落一行日志的成本可以忽略，
           * 但省下的是整轮排查。
           */
          try {
            const tail = String(state.tail || '').trim()
            const events = (state.events || []).slice(-12)
            this.opts.log(`router ${key} 已退出（code=${code}）`)
            if (events.length) this.opts.log(`router ${key} 退出前关键事件：${events.join(' ⏎ ')}`)
            if (tail) this.opts.log(`router ${key} 退出前 stderr 尾部：${tail.slice(-2000)}`)
            else this.opts.log(`router ${key} 退出但没有采集到 stderr`)
          } catch { /* ignore */ }
        }
      })
      // 1.9.44 修 AD-2：两个流都要采集（router 的证据在 stdout，告警/错误在 stderr）
      if (proc.stderr) proc.stderr.on('data', (b) => this._captureRouterOutput(state, b))
      if (proc.stdout) proc.stdout.on('data', (b) => this._captureRouterOutput(state, b))
      await this._waitRouterReady(state, built.sections)
      /**
       * 1.9.73 修 P0-4（第二半）：就绪前再确认一次「我还是当前那个 router」。
       *
       * 端口分配前（L1365/1367）有同样的校验，但从那之后经历了
       * spawn → `_waitRouterReady`（最长 readyTimeoutSec 秒）这段**长 await**：
       * 期间可能已经被 `_killRouter`（切框架/停止推理/另一路启动）取代。
       * 此时再写 `state.ready = true` 就制造出「map 里已经没有它、进程可能已死，
       * 槽位却 ready」的假 running——正是 P0-4 观察到的现场。
       */
      if (this._routers.get(key) !== state || state.generation !== gen) {
        throw statusError(503, 'router 启动被取代')
      }
      state.ready = true
      return state
    }).catch((e) => {
      /**
       * 1.9.20 修：router 起不来时**必须把 stderr 写进日志**。
       *
       * 实测踩到的坑：日志只有「已退出（code=1）」，没有一行原因，
       * 排查时只能靠手动复现 `llama-server --models-preset ...` 对比参数——
       * 而手动跑往往又是好的（环境/端口/时序不同），白白浪费几轮。
       *
       * stderr 的尾部已经由 `_captureRouterOutput` 存在 `state.tail`，
       * 这里直接落日志；`state.events` 里的关键行再单独列一遍。
       */
      try {
        const tail = String(state.tail || '').trim()
        const events = (state.events || []).slice(-12)
        if (events.length) this.opts.log(`router ${key} 关键事件：${events.join(' ⏎ ')}`)
        if (tail) this.opts.log(`router ${key} stderr 尾部：${tail.slice(-1500)}`)
        else this.opts.log(`router ${key} 没有采集到 stderr（进程可能在打印前就退出）`)
      } catch { /* 日志失败不影响抛错 */ }
      // 1.9.73 修 P0-4：只清理「自己这次起的」router，别把同 key 的新实例连带杀掉
      this._killRouter(key, { expect: state })
      throw e
    }).finally(() => {
      if (state.starting === starting) state.starting = null
    })
    state.starting = starting
    return starting
  }

  /**
   * 只留最近一段 router 日志，用于诊断（不无限增长）。
   *
   * 1.9.20 修正：**不能只保留尾部**。实测发现「模型从哪个子进程加载」
   * （`spawning server instance with name=X on port=Y`）出现在早期日志里，
   * 而尾部已被后续请求日志填满，导致排查时看不到关键信息。
   * 所以这里把关键行单独累积到 `state.events`（有上限），永不丢失。
   */
  _captureRouterOutput(state, buf) {
    try {
      const s = buf.toString('utf8')
      state.tail = ((state.tail || '') + s).slice(-8000)
      /**
       * 1.9.44 修 AD-1：尾巴版本号。
       *
       * `_deviceOf()` 用「版本号没变就复用缓存」避免每 3 秒重复解析。
       * router 槽位没有自己的 outputTail/deviceTailVer，所以版本号挂在 router state 上。
       * 每收到一块数据就 +1，语义与单进程路径的 `s.deviceTailVer` 一致。
       */
      state.tailVer = (Number(state.tailVer) || 0) + 1
      /**
       * 1.9.44 修 AD-1（关键）：**落卡证据要单独累积，不能只靠 8000 字符的 tail**。
       *
       * 实测：router 下模型是**按需由子进程加载**的，`offloaded N/N layers to GPU`
       * 与 `using device CUDA0 ...` 只出现一次（加载那一刻）。之后每来一个请求，
       * `slot print_timing` 之类的日志就把 8000 字符的 tail 冲干净了。
       *
       * 结果：`status()` 里 `device` 从「有证据」退化成「全空」——
       * 而我确认过这些行确实在 router 的 stdout 管道里（重定向到文件能 grep 到 6 条）。
       *
       * 所以这里把匹配的行单独留在 `state.evidenceLines`（有上限），
       * `_deviceOf()` 优先解析它。这样证据一次出现过就不会丢。
       */
      const evLine = /offload|using device|model buffer size|compute buffer size|KV buffer size|ggml_(?:cuda|hip|vulkan)_init|found \d+ (?:cuda|vulkan|rocm) devices/i
      const kept = []
      for (const line of s.split(/\r?\n/)) {
        if (line && evLine.test(line)) kept.push(line.trim())
      }
      if (kept.length) {
        state.evidenceLines = [...(state.evidenceLines || []), ...kept].slice(-300)
        state.evidenceVer = (Number(state.evidenceVer) || 0) + 1
      }
      // 关键事件单独留存：启动、模型加载、子进程派生、错误、**实际落卡证据**
      // 1.9.44：把 offload/using device 也收进 events，否则退出时那行
      // 「退出前关键事件」里看不到模型到底上没上卡（AD-1/AD-2 同一类盲区）。
      const key = /spawning server instance|Available models|starting server in router mode|load_model|model loaded|ensure_model|error|failed|listening on|offload|using device/i
      const keep = []
      for (const line of s.split(/\r?\n/)) {
        if (line && key.test(line)) keep.push(line.trim())
      }
      if (keep.length) {
        state.events = [...(state.events || []), ...keep].slice(-200)
      }
      if (s.includes('model loaded') || s.includes('load_model')) state.modelsAt = 0
    } catch { /* ignore */ }
  }

  /**
   * 等 router 就绪。
   *
   * 判定依据是 `/health` 或 `/v1/models` 能响应——**不能只看进程活着**：
   * router 启动后会先打印 "starting server in router mode"，但监听要再等一会儿。
   * 只判进程存活会导致第一批请求打到还没 listen 的端口上（连接被拒）。
   */
  async _waitRouterReady(state, sections) {
    const deadline = Date.now() + (Number(this.opts.readyTimeoutSec) || 120) * 1000
    let lastErr = null
    let lastMismatch = ''
    const want = (sections || []).map((sec) => sec && sec.section).filter(Boolean)
    while (Date.now() < deadline) {
      if (state.spawnError) throw statusError(503, `router ${state.key} 启动失败：${state.spawnError.message || state.spawnError}`)
      if (!state.proc) throw statusError(503, `router ${state.key} 启动失败（引擎已退出）`)
      try {
        const r = await fetch(`http://127.0.0.1:${state.port}/v1/models`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) {
          const j = await r.json().catch(() => null)
          const ids = (j && Array.isArray(j.data) ? j.data : []).map((m) => m && m.id).filter((id) => typeof id === 'string' && id)
          /**
           * 第四轮 R4-SUP-02：就绪判定不能只看 HTTP 200。端口分配与实际 bind 之间的窗口里
           * 可能被别的本地 HTTP 服务占住，`/v1/models` 会返回别人的模型清单（甚至 200 空清单）。
           * 必须确认本插件的全部槽位段名都被应答方识别，才认为自己的 router 已就绪；
           * 与单进程路径 `_probe(port, expectModel)` 的身份校验保持一致。
           */
          if (ids.length > 0 && want.every((id) => ids.includes(id))) {
            state.modelsAt = 0
            return
          }
          const note = ids.length === 0
            ? `router ${state.key} 未返回可用模型清单（端口 ${state.port} 可能被其它服务占用）`
            : `router ${state.key} 未识别模型 ${want.filter((id) => !ids.includes(id)).join('、')}（已识别：${ids.join(', ')}）`
          if (note !== lastMismatch) {
            lastMismatch = note
            this.opts.log(note)
          }
          lastErr = new Error(note)
        } else {
          lastErr = new Error('HTTP ' + r.status)
        }
      } catch (e) { lastErr = e }
      await new Promise((r) => setTimeout(r, 120))
    }
    throw statusError(503, `router ${state.key} 启动超时：${(lastErr && lastErr.message) || '未响应'}`)
  }

  /**
   * 关停某个 router。
   *
   * 1.9.73 修 P0-4：新增 `expect` 选项——**只杀「我认识的那个」router 实例**。
   *
   * 事故现场（真机时序复现）：
   *   第一次 ensure 超时 → 用户/前端立刻重试 → 第二次 ensure 起了一个**新** router
   *   → 第一次的 `.catch` 这时才执行 `_killRouter(key)`
   *   → 它按 key 从 map 里取到的是**新** router，把它杀掉
   *   → 但第二次的启动流程已经/即将写回 `state.ready = true`
   *   → 结果：进程死了、map 也空了，槽位却仍是 ready → 永久 502 且不自愈。
   *
   * 现在 catch 传 `expect: state`，只要 map 里的当前实例不是自己那个就**什么都不做**
   * （说明自己已被取代，清理责任归新流程）。
   *
   * @param {string} key
   * @param {{expect?: object}} [opts] expect = 调用方以为自己持有的 router state
   */
  _killRouter(key, opts = {}) {
    const st = this._routers.get(key)
    if (!st) return
    if (opts && opts.expect && st !== opts.expect) {
      // 已被别的启动流程取代：不碰它（否则会把新进程连带杀掉）
      return
    }
    this._routers.delete(key)
    st.generation += 1
    st.ready = false
    /**
     * 1.9.33：**杀掉 router 时必须同步清掉槽位状态**。
     *
     * 实测故障（对端 192.168.1.3，日志铁证）：
     *
     *   08:24:27  启动 router llamacpp-cuda :2106（4 个模型）
     *   08:30:04  router llamacpp-cuda 全部槽位空闲 180s → 回收
     *   ...之后   POST /v1/chat/completions → 502 ECONNREFUSED 127.0.0.1:2106
     *
     * 502 不是崩溃，是**空闲回收**——但面板一直显示「已就绪」。
     *
     * 根因就在这里：`_killRouter` 只删 `this._routers` 里的记录，
     * **没有清槽位对象上的 `ready=true` / `port`**。
     * 而 `ensure()` 的短路条件正是 `if (s.ready) return`——
     * 于是下次请求认为"还活着"，直接转发到已死的端口，拿到 502。
     *
     * 注意 `_clearRouterSlots` 必须在 delete 之前或之后都能正确工作：
     * 它按 `slot.routerKey === key` 匹配，不依赖 `this._routers`，所以放这里安全。
     */
    this._clearRouterSlots(key, opts.excludeSlotId || '', { plannedRestart: !!opts.plannedRestart })
    const proc = st.proc
    st.proc = null
    if (!proc || proc.killed || proc.exitCode != null) return
    try {
      if (process.platform === 'win32' && proc.pid) {
        /**
         * router 可能带子进程（每个模型一个），必须连树杀。
         *
         * 1.9.73 修 P2：**必须挂 error 监听**（与单进程路径 L932 一致）。
         * 原来这里是裸 spawn：taskkill 启动失败（ENOENT/EPERM/句柄耗尽）时
         * 子进程的 'error' 事件没人接 → Node 抛 uncaughtException → 打死宿主进程。
         * 而这条路在 dispose / 空闲回收 / 切框架时都会走，等于给退出路径埋了雷。
         */
        const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.on('error', (e) => {
          try { this.opts.log(`taskkill router ${key} 失败：${(e && e.message) || e}`) } catch { /* ignore */ }
        })
      } else {
        proc.kill('SIGTERM')
        setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ } }, 2000).unref?.()
      }
    } catch (e) {
      try { this.opts.log(`关闭 router ${key} 失败：${(e && e.message) || e}`) } catch { /* ignore */ }
    }
  }

  /**
   * 1.9.30：router 不可用时，把它名下槽位的 ready/port 一起清掉。
   *
   * 为什么必须有这一步：
   * `_killRouter` 只动 `this._routers`，而槽位对象上缓存的 `ready=true` 是
   * `ensure()` 的短路条件（`if (s.ready) return`）。router 死了但槽位还标着
   * ready，`ensure()` 就再也不会去重建——用户看到模型列表正常、一调用就 502。
   */
  _clearRouterSlots(key, excludeSlotId = '', opts = {}) {
    const plannedRestart = !!(opts && opts.plannedRestart)
    for (const s of this.slots.values()) {
      if (s.routerKey !== key && this._routerKeyFor(s.backend) !== key) continue
      s.ready = false
      s.port = 0
      s.routerKey = null
      s.deviceCache = null
      s.deviceCacheVer = -1
      // 第四轮 R4-SUP-03：清掉正在进行的启动标记时同时推进代次，让旧 ensure 的后续
      // 断言/失败清理知道自己已经被取代，不会杀掉随后新建的 router 及其槽位状态。
      // 但如果是调用方自己触发的 router 重建（excludeSlotId），不能取消调用方自己。
      if (plannedRestart) continue
      if (excludeSlotId && s.id === excludeSlotId) continue
      if (s.starting) s.generation = (Number(s.generation) || 0) + 1
      s.starting = null
    }
  }

  /** 该槽位是否由 router 承载（是则它没有自己的 port/pid） */
  _routerOf(slot) {
    if (!slot) return null
    const key = this._routerKeyFor(slot.backend)
    if (!key) return null
    const st = this._routers.get(key)
    if (!st || !st.ready) return null
    return st
  }

  /**
   * 1.9.104：router 里每个模型的**真实**加载状态（唯一事实来源 = llama.cpp 自己）。
   *
   * 事故背景（用户原话）：「别点击运行实际没运行，或者已经掉了但还显示运行中，
   * 实际没有模型加载但前端还显示模型加载绿灯」。
   *
   * 根因：s.ready 只是「ensure 成功过」的插件侧缓存。router 是懒加载的：
   *   - 引擎起来了不等于模型加载了（首次请求才加载）；
   *   - 模型被 llama.cpp 的 --cache-idle-slots 清理或 LRU 驱逐卸掉，插件不知道；
   *   - router 进程被外部杀掉时若 exit 回调没跑到，状态还会停在旧的绿灯上。
   * 于是界面长期绿着，直到用户真发请求撞上 502 或几十秒冷启动。
   *
   * 现在每 2 秒问一次 router 自己的 /v1/models（本地回环，毫秒级），
   * 拿 status.value（loaded / loading / unloaded）当事实来源：
   *   - 模型被卸载 → 槽位立刻显示「未加载」，下次请求重新懒加载；
   *   - 连续 3 次探测失败 → 判定 router 已死 → 清进程与槽位状态（立刻变灰）。
   */
  _probeRouters() {
    const now = Date.now()
    if (now - (this._probeAt || 0) < 2000) return this._probePending || Promise.resolve()
    if (this._probePending) return this._probePending
    if (!this._routers.size) return Promise.resolve()
    this._probeAt = now
    this._probePending = (async () => {
      for (const [key, st] of [...this._routers]) {
        if (!st || !st.ready || !st.proc) continue
        const port = Number(st.port)
        if (!(port > 0)) continue
        /**
         * 第三轮 runtime：router 正在处理长请求/流式生成时，它自己的 /v1/models 可能排队或
         * 超过 1500ms 才回；旧实现连续 3 次失败就 killRouter，把正在服务的请求直接打断
         * （chat fetch failed: terminated；面板随后变灰）。有请求在飞时跳过本次探测，不累计失败。
         */
        const busyNow = () => [...this.slots.values()].some((s) => s && s.routerKey === key && (Number(s.busy) || 0) > 0) || this.busyGlobal > 0
        if (busyNow()) { st.probeFailures = 0; continue }
        try {
          const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(1500) })
          if (this._routers.get(key) !== st) continue
          if (!r.ok) throw new Error('HTTP ' + r.status)
          const j = await r.json().catch(() => null)
          if (this._routers.get(key) !== st) continue
          const list = j && Array.isArray(j.data) ? j.data : []
          const map = new Map()
          for (const m of list) {
            const id = String((m && m.id) || '')
            if (!id) continue
            const raw = (m && m.status && (m.status.value || m.status)) || ''
            const v = String(raw).toLowerCase()
            map.set(id, v === 'loaded' ? 'loaded' : v === 'loading' ? 'loading' : 'unloaded')
          }
          st.modelStates = map
          st.probedAt = Date.now()
          st.probeFailures = 0
          st.lastProbeError = ''
        } catch (e) {
          if (this._routers.get(key) !== st) continue
          if (busyNow()) { st.probeFailures = 0; st.lastProbeError = ''; continue }
          st.probeFailures = (Number(st.probeFailures) || 0) + 1
          st.lastProbeError = String((e && e.message) || e)
          if (st.probeFailures >= 3) {
            try {
              this.opts.log(`router ${key} 连续 ${st.probeFailures} 次状态探测失败（${st.lastProbeError}），判定已失效`)
            } catch { /* ignore */ }
            this._killRouter(key, { expect: st })
          }
        }
      }
    })().catch(() => {}).finally(() => { this._probePending = null })
    /** 返回本次探测的 promise：测试和需要「探测完再读状态」的调用方可以直接 await */
    return this._probePending
  }

  /** 给状态输出用：router 的概要信息 */
  routerStatus() {
    const out = []
    for (const [key, st] of this._routers) {
      out.push({
        backend: key,
        port: st.port,
        ready: !!st.ready,
        presetFile: st.presetFile || '',
        /** 1.9.104：每个模型的真实状态（loaded / loading / unloaded / unknown） */
        models: (st.sections || []).map((s) => ({
          slotId: s.slotId,
          section: s.section,
          state: st.modelStates ? (st.modelStates.get(s.section) || 'unknown') : 'unknown',
        })),
        probedAt: Number(st.probedAt) || 0,
        probeFailures: Number(st.probeFailures) || 0,
      })
    }
    return out
  }

  /* ---------------------------------------------------------- 代理 */

  /** 用新的槽位定义热更新：新增/修改的槽位按需起，删掉的立刻回收 */
  updateSlots(defs) {
    if (this.disposed) throw statusError(503, 'supervisor disposed')
    const next = new Map()
    for (const s of defs || []) {
      const old = this.slots.get(s.id)
      if (old && old.launchSignature === launchSignature(s)) {
        if (s.enabled === false && old.enabled !== false) this._kill(old)
        for (const key of old.definitionKeys) {
          if (!Object.hasOwn(s, key)) delete old[key]
        }
        Object.assign(old, s, {
          idleSec: s.idleSec ?? 60, keepLoaded: s.keepLoaded === true, enabled: s.enabled !== false,
          definitionKeys: Object.keys(s)
        })
        next.set(s.id, old)
      } else {
        if (old) this._kill(old)
        next.set(s.id, newSlot(s))
      }
    }
    for (const [id, s] of this.slots) if (!next.has(id)) this._kill(s)
    this.slots = next
  }

  _pickSlot(body) {
    const raw = body && typeof body.model === 'string' ? body.model.trim() : ''
    if (!raw) return null
    const want = raw.toLowerCase()
    const enabled = [...this.slots.values()].filter((s) => s.enabled !== false)
    /**
     * 1.9.20：router 槽位优先按 **INI 段名**精确匹配。
     *
     * 必须放在最前面：段名可能和文件名主干相同（如 alias = 文件名），
     * 也可能完全不同（alias = "translator"）。先比段名能保证
     * 「/v1/models 返回什么 id，回传什么 id 就能路由」，不让用户猜。
     */
    const byRouter = enabled.find((s) => s.routerModel && String(s.routerModel).toLowerCase() === want)
    if (byRouter) return byRouter
    // 1.6.4：GGUF 槽位的 model 是**文件绝对路径**，而客户端（扩展、脚本）通常只会填
    // 短名（Qwen2.5-1.5B-Instruct-Q4_K_M）。以前只做 model === 严格比较 → 404
    // "model is not enabled in the active runtime"。现在 name / alias / alsoServes /
    // 完整路径 / 文件名（含与不含扩展名）都认，且大小写不敏感。
    return enabled.find((s) => modelIdsOf(s, { includeName: true }).some((id) => id.toLowerCase() === want)) || null
  }

  /** 该槽位对外可用的 model id（给 404 提示与 /v1/models 用） */
  /**
   * `/v1/models` 要列出的模型 id。
   *
   * 1.9.12：**同一个模型只能出现一次**。
   * `modelIdsOf()` 是给「请求匹配」用的，对路径型模型会刻意返回多个别名
   * （不带后缀 / 带 .gguf / 完整路径），这样客户端用任意写法都能命中。
   * 但直接拿它当模型列表，就会把**同一个模型列 3 遍**——对端实测：
   *   Hy-MT2-1.8B-Q8_0 / Hy-MT2-1.8B-Q8_0.gguf / D:\...\Hy-MT2-1.8B-Q8_0.gguf
   * 后者更是把本机绝对路径暴露给了所有 API 客户端。
   *
   * 这里按「模型身份」收敛：同一槽位只取最友好的那一个名字
   * （优先 slot.name，其次去后缀的文件名）；不同槽位之间再按小写去重。
   */
  _advertisedModels() {
    const out = []
    const seen = new Set()
    const push = (id) => {
      const s = String(id == null ? '' : id).trim()
      if (!s) return
      const key = s.toLowerCase()
      if (seen.has(key)) return
      // 同一身份已用别的写法出现过（如先去后缀名、后到完整路径）也不再重复
      if (looksLikePath(s) && [...seen].some((k) => !looksLikePath(k) && sameModelIdentity(k, s))) return
      seen.add(key)
      out.push(s)
    }
    for (const s of this.slots.values()) {
      if (s.enabled === false) continue
      /**
       * 1.9.20：router 槽位对外暴露的 model id 是 **INI 段名**，
       * 不是文件名/路径。原因：router 只认段名，客户端拿到的必须是它
       * 能直接回传的 id；否则「从 /v1/models 取 id → 调用」这条标准链路会断
       * （实测过：列表给文件名，按文件名调用 router 不认）。
       */
      // 共享 router 槽位也要广告 alsoServes（R5-ROUTE-01：两条 continue 分支曾跳过它，
      // 导致 _pickSlot 能路由、FLM 也广告、唯独 llama.cpp 不列在 /v1/models）
      const pushAlso = () => { for (const a of s.alsoServes || []) push(a) }
      if (s.routerModel) { push(s.routerModel); pushAlso(); continue }
      /**
       * 1.9.79 修：**llama.cpp 槽位在「还没加载」时也要给段名**。
       *
       * 上面 1.9.20 的注释已经写明「router 槽位对外暴露的 id 是 INI 段名」，
       * 但那只在 `routerModel` 有值（也就是已经加载过）时成立。首次请求之前
       * `routerModel` 是 null，于是掉进下面的 modelIdsOf 分支，广告出**文件名主干**
       * （本机是 `LFM3-Omni-2B-Q4_K_M`）；加载完成后再查 `/v1/models` 又变成 `vision`。
       * 同一个模型前后两个 id：客户端把列表缓存下来、或把 id 写进配置，就会在
       * 「刚启动」和「已加载」两种状态下看到不同的东西（能路由是 modelIdsOf 兜底匹配，
       * 但 id 不稳定本身就是缺陷）。
       *
       * `s.alias` 是 project() 之后的投影值，与 router 段名同源（见 routerSlotProjection），
       * 所以直接用它。
       */
      if (String(s.backend || '').startsWith('llamacpp') && s.alias) { push(s.alias); pushAlso(); continue }
      // 优先给「短模型名」：取 modelIdsOf 里第一个不带路径、也不带 .gguf 后缀的写法。
      // **不能用 slot.name**——那是给人看的显示名（如「Qwen3.5 0.8B (NPU)」），
      // 带空格和括号，当 API 的 model id 用不了（旧测试正是这么卡住的）。
      const ids = modelIdsOf(s)
      const preferred = ids.find((id) => !looksLikePath(id) && !/\.gguf$/i.test(id)) || ids.find((id) => !looksLikePath(id)) || ids[0]
      push(preferred)
      // alsoServes 是真的「顺带服务的另一个模型」，要保留
      pushAlso()
    }
    return out
  }

  _bodyLimit() {
    const n = Number(this.opts.maxBodyBytes)
    return Number.isFinite(n) && n > 0 ? n : 32 * 1024 * 1024
  }

  _sendJson(res, status, payload) {
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) { try { res.destroy() } catch { /* ignore */ } return }
    const text = JSON.stringify(payload)
    try {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(text)
    } catch { try { res.end() } catch { /* ignore */ } }
  }

  _deny(res, status, message) {
    this._sendJson(res, status, { error: { message } })
  }

  _route(req, res) {
    const method = String(req.method || 'GET').toUpperCase()
    const pathname = String(req.url || '/').split('?')[0]

    // ---- CORS ----
    // 控制面：只回显白名单 origin，绝不反射任意 Origin（审计 R-01 / PA-02）。
    // 推理面（1.6.3）：浏览器扩展（chrome-extension:// / moz-extension://）与打开
    // 「局域网免 token（仅推理）」后的任意来源都必须能读到响应 —— 否则这里 403
    // "origin not allowed"，而客户端只会看到 HTTP 403 并翻译成"服务端要求鉴权"，
    // 排查方向完全跑偏（1.6.2 之前的真实故障）。
    // 放宽的只是"能不能读响应头"：推理面不读 cookie，鉴权判定完全不变。
    const origin = String(req.headers.origin || '')
    const inferencePath = /^\/v1(\/|$)/.test(pathname)
    /**
     * 1.9.73 修 P1-8：**「免 token」与「反射任意 Origin」必须解耦**。
     *
     * 旧代码：`allowLanNoToken === true` 时，推理面把**任意 Origin 原样回显**，
     * 且该路径本来就不校验 token。实测（现网 lanAccess+lanNoAuth 都开、token 为空）：
     *   OPTIONS /v1/chat/completions  Origin: https://evil.example.com → 204
     *   GET     /v1/models            Origin: https://evil.example.com → 200
     *   Access-Control-Allow-Origin: https://evil.example.com
     * 也就是说：用户在浏览器里打开的**任意网站**都能用 JS 调本机模型并读回结果
     * （不需要 DNS rebinding，也不需要用户点同意）。
     *
     * 关键区分：「局域网里的其它软件」用的是脚本/HTTP 客户端，**根本不看 CORS**；
     * 会受这一行影响的只有「浏览器页面跨域读响应」。所以关掉反射
     * **不会**破坏局域网的正常调用，只是拿掉了「任意网页白嫖算力/读取结果」这条路。
     *
     * 仍然放行的例外（都是真实需求）：
     *   - 浏览器扩展（chrome-extension:// / moz-extension://）：扩展没有同源页面概念；
     *   - 无 Origin 的请求：脚本、curl、OpenAI SDK——CORS 对它们不适用；
     *   - 白名单 origin（本机回环页面、绑定网卡上的页面）。
     */
    const strictOriginRoute = pathname === '/npu'
      || String(pathname || '').startsWith('/npu/')
      || String(pathname || '').startsWith('/v1/workflows')
      || String(pathname || '').startsWith('/v1/scheduler')
    const corsExtension = inferencePath && !strictOriginRoute && isExtensionOrigin(origin)
    const strictOriginOk = !!origin && this._configuredOrigins().includes(normalizeOrigin(origin))
    const originOk = !!origin && (strictOriginRoute ? strictOriginOk : this._isOriginAllowed(origin))
    const corsOk = originOk || (!!origin && corsExtension)
    if (corsOk) {
      // 白名单 origin 回显规范化值；扩展 origin 按原样回显（含 scheme，如 chrome-extension://）
      res.setHeader('access-control-allow-origin', originOk ? normalizeOrigin(origin) : origin)
      res.setHeader('vary', 'origin')
      res.setHeader('access-control-allow-headers', 'content-type, authorization')
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('access-control-max-age', '600')
    }
    if (method === 'OPTIONS') {
      // 不带 Origin 的 OPTIONS 不是浏览器预检，保持旧行为（204）以免打断非浏览器客户端
      if (!origin) { res.writeHead(204); res.end(); return }
      if (corsOk) { res.writeHead(204); res.end(); return }
      this._deny(res, 403, 'origin not allowed')
      return
    }

    // ---- Host 校验：防 DNS rebinding / 跨站盲写（审计 PA-02）----
    // 只绑 loopback 时保持旧语义（只认本机名）；绑 LAN 时默认 strictHost。
    const hostName = hostnameOf(req.headers.host)
    if (!this._hostAllowed(hostName)) { this._deny(res, 403, 'host not allowed'); return }
    if (origin && !corsOk) { this._deny(res, 403, 'origin not allowed'); return }

    // 写操作必须是 JSON：text/plain 的跨站简单请求（CSRF）在这里被挡掉
    const ctype = String(req.headers['content-type'] || '').toLowerCase()
    const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
    if (isWrite && ctype && !ctype.startsWith('application/json')) {
      this._deny(res, 415, 'content-type must be application/json')
      return
    }

    /**
     * 1.9.73 修 P1-12：**带 Origin 的写请求必须过白名单**（浏览器 CSRF 面）。
     *
     * 事故现场（Lead 实测，现网配置）：
     *   token 为空 + 绑 LAN 时，`_authMode` 的判据是
     *     `if (tok && lanOpen && ... && controlPlane) → 要求 Bearer`
     *   —— `tok` 为空就整段跳过，于是**本机来源直接放行控制面**。
     *   而 CORS 白名单把「任意 loopback 页面」都算合法来源（旧语义），
     *   于是从 `http://127.0.0.1:9999`（本机任何一个 dev server / 本地页面）
     *   发起 `POST http://192.168.1.3:47300/npu/config` 会：预检 204 →
     *   请求到达 handler → **真的改写了用户的 dsh-npu.json**（实测 200 且落盘）。
     *
     * 修法：写请求只要带了 Origin（= 来自浏览器页面），该 Origin 必须命中
     * 配置白名单（DSH 面板 origin / 本插件 front origin）。放宽的部分：
     *   - 不带 Origin 的请求保持可用（curl / 运维脚本 / OpenAI SDK 都没有 Origin，
     *     这是**不能破**的既有用法）；
     *   - 浏览器扩展 origin 不适用同源模型，放行，但控制面本身仍要过下面的鉴权。
     * 这样「本机页面跨域写配置」被关掉，而「脚本改配置」不受影响。
     */
    const isControlPlane = pathname === '/npu' || String(pathname || '').startsWith('/npu/')
    if (isWrite && origin && isControlPlane && !isExtensionOrigin(origin)) {
      /**
       * **注意不能用 `_isOriginAllowed()`**：它的语义是「CORS 可读」，里面有一条
       * 旧式放宽 `if (isLoopbackHost(host)) return true`——**任意端口的本机页面都算**。
       * 那正是漏洞本身（`http://127.0.0.1:9999` 就是靠这条过的）。
       *
       * 控制面写请求只认 `_configuredOrigins()`（显式白名单）：
       * 由 index.js 注入的 frontOrigins（DSH 面板 origin + 本插件 front origin，
       * **带确切端口**），以及宿主编排的 allowedOrigins。
       * 于是「随便起一个本地 dev server 就能改配置」这条路被关掉，
       * 而真正的面板（端口对得上）不受影响。
       */
      const strictOk = this._configuredOrigins().includes(normalizeOrigin(origin))
      if (!strictOk) {
        this._deny(res, 403, 'origin not allowed for control-plane write')
        return
      }
    }

    // ---- 鉴权 ----
    //  - 绑到局域网时，非本机来源默认要 Bearer token；没配 token 直接 403（fail-closed）。
    //  - 1.2.0：允许用户显式打开「局域网免 token（仅推理）」——此时局域网来源可无 token
    //    访问 /v1/* 推理接口，但控制面 /npu/*（配置/进程/下载）仍然必须 token 或本机来源。
    //  - 本机来源（127.0.0.1 / ::1 / 本机网卡 IP）对 /v1/* 不强制；
    //    审计 R-01：LAN 模式下控制面即使本机来源也要求 Bearer（opts.controlPlaneLocalToken）。
    const remote = (req.socket && (req.socket.remoteAddress || '')) || ''
    const isLocal = this._isLocalRemote(remote)
    const auth = req.headers.authorization || ''
    const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const token = this.opts.apiToken || ''
    const authMode = this._authMode({ pathname, isLocal, got, token })
    if (authMode === 'deny-no-token') {
      // 1.6.2：开关已经打开时，别再提示"去打开开关"，直接说清楚免 token 只覆盖 /v1/*
      const why = this.opts.allowLanNoToken === true
        ? '这个地址不属于推理接口：局域网免 token 只覆盖 /v1/*（如 GET /v1/models、POST /v1/chat/completions）。控制面（/npu/*、/plugins-*）仍需 apiToken，或从本机访问。'
        : '这个端口对局域网开放，但没设置 apiToken；先在 dsh-npu 设置面板里填一个 token，或显式打开「局域网免 token（仅推理）」。'
      this._deny(res, 403, why)
      return
    }
    if (authMode === 'deny-token') {
      this._deny(res, 401, 'unauthorized')
      return
    }

    // ---- 请求体上限（审计 R-17）：声明超限时不必读流 ----
    const limit = this._bodyLimit()
    const declared = Number(req.headers['content-length'] || 0)
    const chunks = []
    let size = 0
    let tooLarge = false

    const oversized = () => {
      tooLarge = true
      const text = JSON.stringify({ error: { message: 'request too large', limit } })
      if (!res.headersSent) {
        try {
          res.writeHead(413, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(text),
            connection: 'close'
          })
          // 先把 413 写出去，再断开连接（旧实现直接 destroy，客户端只看到 socket 重置）
          res.end(text, () => { try { req.destroy() } catch { /* ignore */ } })
        } catch { try { req.destroy() } catch { /* ignore */ } }
      } else {
        try { req.destroy() } catch { /* ignore */ }
      }
    }

    if (declared > limit) { oversized(); return }

    // 插件自己的管理接口（配置读写、模型清单）：鉴权、Host/Origin 校验之后才放行
    if (this.opts.extraRoute && this.opts.extraRoute(req, res)) return
    // extraRoute 没接住才继续走代理；它可能是异步读取 body 的，这里重新挂监听会重复，
    // 所以 /npu/* 之外只处理 /v1/* 与 /npu/status。
    req.on('error', () => { /* 客户端中断：不冒未捕获异常 */ })
    req.on('data', (c) => {
      if (tooLarge) return
      size += c.length
      if (size > limit) { oversized(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (tooLarge) return
      Promise.resolve()
        .then(() => this._handleBody(req, res, pathname, chunks))
        .catch((e) => {
          try { this.opts.log(`代理请求处理失败：${(e && e.message) || e}`) } catch { /* ignore */ }
          if (!res.headersSent) this._deny(res, 500, String((e && e.message) || e))
          else { try { res.end() } catch { /* ignore */ } }
        })
    })
  }

  _trackRequest(req, res) {
    const existing = this._requests.get(res)
    if (existing) return existing
    const controller = new AbortController()
    let settled = false
    let released = false
    let resolveFinished
    const finished = new Promise((resolve) => { resolveFinished = resolve })
    this.beginBusy()
    const finish = () => {
      if (settled) return
      settled = true
      req.off('aborted', abort)
      res.off('finish', finish)
      res.off('close', close)
      res.off('error', abort)
      resolveFinished()
    }
    // 响应断开后仍等待处理链的 finally，避免混合钩子尚在清理时回收引擎。
    const release = () => {
      if (released) return
      released = true
      this.endBusy()
    }
    const close = () => { controller.abort(); finish() }
    const abort = () => { close(); if (!res.destroyed) res.destroy() }
    res.once('finish', finish)
    res.once('close', close)
    res.once('error', abort)
    req.once('aborted', abort)
    const state = { signal: controller.signal, finished, release }
    this._requests.set(res, state)
    req.npuSignal = controller.signal
    if (req.aborted || res.destroyed) abort()
    else if (res.writableFinished) finish()
    return state
  }

  async _handleBody(req, res, pathname, chunks) {
    if (req.aborted || res.destroyed) return
    const method = String(req.method || 'GET').toUpperCase()
    if (pathname === '/npu/status') {
      if (method !== 'GET') { this._deny(res, 405, 'method not allowed'); return }
      this._sendJson(res, 200, this.status())
      return
    }
    // 1.6.2：`/v1` 与 `/v1/` 给一个自述页 —— 在另一台电脑上"直接访问端口"探活是最常见的
    // 验证方式，之前这里走 404 'not found'，用户分不清是"没通"还是"没鉴权"。
    if (pathname === '/v1' || pathname === '/v1/') {
      if (method !== 'GET') { this._deny(res, 405, 'method not allowed'); return }
      const slots = [...this.slots.values()].filter((s) => s.enabled !== false)
      this._sendJson(res, 200, {
        ok: true,
        service: 'dsh-npu',
        message: '本地推理代理在线；OpenAI 兼容接口见 endpoints。',
        front: this.frontURL,
        endpoints: {
          models: 'GET /v1/models',
          chat: 'POST /v1/chat/completions',
          completions: 'POST /v1/completions',
          embeddings: 'POST /v1/embeddings',
          audio_speech: 'POST /v1/audio/speech',
          ...(typeof this.opts.hasAsr === 'function' && this.opts.hasAsr()
            ? { audio_transcriptions: 'POST /v1/audio/transcriptions' }
            : {}),
          images: 'POST /v1/images/generations',
          videos: 'POST /v1/videos/generations',
          video_jobs: 'GET /v1/videos/jobs/:id',
          scheduler: 'GET /v1/scheduler/status',
          workflows: 'GET /v1/workflows | POST /v1/workflows/run',
        },
        slots: slots.map((s) => ({ id: s.id, model: s.model, ready: !!s.ready })),
      })
      return
    }
    if (pathname === '/v1/models') {
      if (method !== 'GET') { this._deny(res, 405, 'method not allowed'); return }
      /**
       * 1.9.76：`/v1/models` 不再只有 id/object/owned_by——**能力也一起广告**。
       *
       * 用户要求：「让其他插件或者程序调用 NPU 模型时更智能」。
       *
       * OpenAI 的模型清单是外部程序唯一能提前拿到的元数据入口：一个客户端
       * 想知道「这个 model 能不能吃图片 / 能不能出向量 / 擅长什么任务」，
       * 现在只能盲试（打一次 chat 看报错）。这里补上标准字段 + 一个命名空间字段：
       *
       *   - `capabilities`（OpenAI 规范里就有，vLLM / llama.cpp 也在用）
       *     → ['completion','chat','vision','embedding','audio-in','audio-out']
       *   - `dsh_npu`（本插件的扩展命名空间）
       *     → { role, tasks, endpoints, context_window, backend }
       *
       * 纯新增字段：老客户端只读 id，不受影响；新客户端可以按 task 选模型。
       * 不含路径、不含端口——/v1/models 是给外人看的，本机目录不该漏出去。
       */
      const slots = [...this.slots.values()].filter((s) => s.enabled !== false)
      /** 对外 model id → 槽位 + 能力（同一个模型多别名时共用一份推导结果） */
      const byId = new Map()
      for (const s of slots) {
        if (!byId.has(s.id)) byId.set(s.id, { slot: s, cap: capabilitiesOfSlot(s) })
        for (const id of modelIdsOf(s)) if (!byId.has(id)) byId.set(id, { slot: s, cap: byId.get(s.id).cap })
        if (s.routerModel && !byId.has(String(s.routerModel))) byId.set(String(s.routerModel), byId.get(s.id))
      }
      // 1.6.4：同时列出短名与（GGUF 槽位的）路径，客户端挑第一个就是能直接用的短名
      const data = this._advertisedModels().map((id) => {
        const hit = byId.get(id) || null
        const entry = { id, object: 'model', owned_by: 'local-npu' }
        if (!hit) return entry
        entry.capabilities = openAICapabilities(hit.cap)
        entry.context_window = Number(hit.slot.contextWindow) || 0
        entry.dsh_npu = {
          role: String(hit.slot.role || ''),
          tasks: hit.cap.tasks,
          labels: hit.cap.labels,
          endpoints: hit.cap.endpoints,
          input_modalities: hit.cap.inputModalities,
          output_modalities: hit.cap.outputModalities,
          backend: String(hit.slot.backend || ''),
        }
        return entry
      })
      this._sendJson(res, 200, { object: 'list', data, tasks: collectTasks(slots) })
      return
    }
    if (pathname === '/v1/audio/transcriptions') {
      if (method !== 'POST') { this._deny(res, 405, 'method not allowed'); return }
      if (typeof this.opts.handleAudioTranscription !== 'function') {
        this._deny(res, 503, '内置语音识别（ASR）尚未挂载')
        return
      }
      let asrBody
      try { asrBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        this._deny(res, 400, 'invalid JSON object'); return
      }
      if (!asrBody || typeof asrBody !== 'object' || Array.isArray(asrBody)) {
        this._deny(res, 400, 'request body must be a JSON object'); return
      }
      const state = this._trackRequest(req, res)
      try {
        if (state.signal.aborted) return
        const out = await this.opts.handleAudioTranscription(asrBody, { signal: state.signal })
        if (!state.signal.aborted && !res.headersSent) this._sendJson(res, 200, out)
      } catch (e) {
        if (state.signal.aborted) return
        if (!res.headersSent) this._deny(res, (e && e.status) || 503, String((e && e.message) || e))
        else if (!res.destroyed && !res.writableEnded) { try { res.destroy() } catch { /* ignore */ } }
      } finally {
        this._ensureResponseClosed(res, state)
        await state.finished
        state.release()
      }
      return
    }
    if (pathname === '/v1/audio/speech') {
      if (method !== 'POST') { this._deny(res, 405, 'method not allowed'); return }
      if (typeof this.opts.handleAudioSpeech !== 'function') {
        this._deny(res, 503, '内置语音合成（ONNX TTS）尚未挂载')
        return
      }
      let ttsBody
      try { ttsBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        this._deny(res, 400, 'invalid JSON object'); return
      }
      if (!ttsBody || typeof ttsBody !== 'object' || Array.isArray(ttsBody)) {
        this._deny(res, 400, 'request body must be a JSON object'); return
      }
      const state = this._trackRequest(req, res)
      try {
        if (state.signal.aborted) return
        if (ttsBody.stream === true && typeof this.opts.handleAudioSpeechStream === 'function') {
          await this.opts.handleAudioSpeechStream(ttsBody, res, { signal: state.signal })
          return
        }
        const out = await this.opts.handleAudioSpeech(ttsBody, { signal: state.signal })
        if (!state.signal.aborted && !res.headersSent) {
          res.writeHead(out.status || 200, {
            'content-type': out.contentType || 'audio/wav',
            'content-length': out.body ? out.body.length : 0,
          })
          res.end(out.body)
        }
      } catch (e) {
        if (state.signal.aborted) return
        if (!res.headersSent) this._deny(res, (e && e.status) || 503, String((e && e.message) || e))
        else if (!res.destroyed && !res.writableEnded) { try { res.destroy() } catch { /* ignore */ } }
      } finally {
        this._ensureResponseClosed(res, state)
        await state.finished
        state.release()
      }
      return
    }
    if (pathname === '/v1/images/generations') {
      if (method !== 'POST') { this._deny(res, 405, 'method not allowed'); return }
      if (typeof this.opts.handleImageGenerate !== 'function') {
        this._deny(res, 404, 'not found: ' + req.url)
        return
      }
      let imgBody
      try { imgBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        this._deny(res, 400, 'invalid JSON object'); return
      }
      if (!imgBody || typeof imgBody !== 'object' || Array.isArray(imgBody)) {
        this._deny(res, 400, 'request body must be a JSON object'); return
      }
      const state = this._trackRequest(req, res)
      try {
        if (state.signal.aborted) return
        const out = await this.opts.handleImageGenerate(imgBody, { priority: 'interactive', signal: state.signal })
        if (!state.signal.aborted && !res.headersSent) this._sendJson(res, 200, out)
      } catch (e) {
        if (state.signal.aborted) return
        if (!res.headersSent) this._deny(res, (e && e.status) || 503, String((e && e.message) || e))
        else if (!res.destroyed && !res.writableEnded) { try { res.destroy() } catch { /* ignore */ } }
      } finally {
        this._ensureResponseClosed(res, state)
        await state.finished
        state.release()
      }
      return
    }
    if (pathname === '/v1/videos/generations') {
      if (method !== 'POST') { this._deny(res, 405, 'method not allowed'); return }
      if (typeof this.opts.handleVideoGenerate !== 'function') {
        this._deny(res, 404, 'not found: ' + req.url)
        return
      }
      let vidBody
      try { vidBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        this._deny(res, 400, 'invalid JSON object'); return
      }
      if (!vidBody || typeof vidBody !== 'object' || Array.isArray(vidBody)) {
        this._deny(res, 400, 'request body must be a JSON object'); return
      }
      const state = this._trackRequest(req, res)
      try {
        if (state.signal.aborted) return
        const out = await this.opts.handleVideoGenerate(vidBody, { priority: 'interactive', signal: state.signal })
        if (!state.signal.aborted && !res.headersSent) this._sendJson(res, out && out.status === 'queued' ? 202 : 200, out)
      } catch (e) {
        if (state.signal.aborted) return
        if (!res.headersSent) this._deny(res, (e && e.status) || 503, String((e && e.message) || e))
        else if (!res.destroyed && !res.writableEnded) { try { res.destroy() } catch { /* ignore */ } }
      } finally {
        this._ensureResponseClosed(res, state)
        await state.finished
        state.release()
      }
      return
    }
    if (pathname.startsWith('/v1/videos/jobs/')) {
      if (method !== 'GET') { this._deny(res, 405, 'method not allowed'); return }
      let jobId
      try { jobId = decodeURIComponent(pathname.slice('/v1/videos/jobs/'.length)) } catch {
        this._deny(res, 400, 'invalid video job id encoding'); return
      }
      const job = typeof this.opts.handleVideoJob === 'function' ? this.opts.handleVideoJob(jobId) : null
      if (!job) { this._deny(res, 404, 'video job not found'); return }
      this._sendJson(res, 200, job)
      return
    }
    if (pathname === '/v1/scheduler/status') {
      if (method !== 'GET') { this._deny(res, 405, 'method not allowed'); return }
      const snap = typeof this.opts.handleSchedulerStatus === 'function' ? this.opts.handleSchedulerStatus() : null
      if (!snap) { this._deny(res, 503, '调度器尚未挂载'); return }
      this._sendJson(res, 200, { ok: true, ...snap })
      return
    }
    if (pathname === '/v1/workflows' || pathname === '/v1/workflows/run' || pathname.startsWith('/v1/workflows/')) {
      if (typeof this.opts.handleWorkflow !== 'function') {
        this._deny(res, 503, '工作流引擎尚未挂载')
        return
      }
      let wfBody = null
      if (method === 'POST') {
        try { wfBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {
          this._deny(res, 400, 'invalid JSON object'); return
        }
      }
      const state = this._trackRequest(req, res)
      try {
        if (state.signal.aborted) return
        const out = await this.opts.handleWorkflow(method, pathname, wfBody, { signal: state.signal })
        if (!state.signal.aborted && !res.headersSent) this._sendJson(res, out && out._status ? out._status : 200, out)
      } catch (e) {
        if (state.signal.aborted) return
        if (!res.headersSent) this._deny(res, (e && e.status) || 503, String((e && e.message) || e))
        else if (!res.destroyed && !res.writableEnded) { try { res.destroy() } catch { /* ignore */ } }
      } finally {
        this._ensureResponseClosed(res, state)
        await state.finished
        state.release()
      }
      return
    }
    if (!inferencePaths.has(pathname)) { this._deny(res, 404, 'not found: ' + req.url); return }
    if (method !== 'POST') { this._deny(res, 405, 'method not allowed'); return }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
      this._deny(res, 400, 'invalid JSON object'); return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      this._deny(res, 400, 'request body must be a JSON object'); return
    }
    if (typeof body.model !== 'string' || !body.model.trim()) {
      this._deny(res, 400, 'model is required'); return
    }
    try { this._assertAvailable() } catch (e) { this._deny(res, e.status || 503, e.message); return }
    const state = this._trackRequest(req, res)
    try {
      if (state.signal.aborted) return
      if (await this._tryHybrid(req, res, body, chunks)) return
      if (!state.signal.aborted) await this._forward(req, res, body, chunks)
    } catch (e) {
      if (!state.signal.aborted) this._deny(res, e.status || 502, String(e.message || e))
    } finally {
      this._ensureResponseClosed(res, state)
      await state.finished
      state.release()
    }
  }

  _ensureResponseClosed(res, state) {
    if (!res || res.writableEnded || res.destroyed) return
    if (!res.headersSent) {
      try { res.writeHead(state && state.signal && state.signal.aborted ? 499 : 500) } catch { /* ignore */ }
    }
    try { res.end() } catch { /* ignore */ }
  }

  /**
   * 调用 opts.tryHybrid(req, res, body)。
   * 返回 true 表示响应已经（或即将）由钩子写出，调用方不再直连；
   * 钩子抛错且尚未发头时回退直连（返回 false）。
   */
  async _tryHybrid(req, res, body, chunks) {
    const hook = this.opts.tryHybrid
    if (typeof hook !== 'function') return false
    try {
      // 便利：hybrid 若要重放原始字节（SSE/多模态）可直接用 req.rawBody
      if (chunks && chunks.length) req.rawBody = Buffer.concat(chunks)
      const handled = await hook(req, res, body)
      // 已经发头就没有「回退直连」的余地了：按已接管处理，并保证响应不会悬挂
      if (res.headersSent) {
        if (!res.writableEnded) { try { res.end() } catch { /* ignore */ } }
        return true
      }
      if (!handled) return false
      if (!res.writableEnded) { try { res.end() } catch { /* ignore */ } }
      return true
    } catch (e) {
      try { this.opts.log(`hybrid 钩子异常，回退直连：${(e && e.message) || e}`) } catch { /* ignore */ }
      if (res.headersSent) {
        if (!res.writableEnded) { try { res.end() } catch { /* ignore */ } }
        return true
      }
      return false
    }
  }

  async _forward(req, res, body, chunks) {
    if (req.aborted || res.destroyed || res.writableEnded) return
    try { this._assertAvailable() } catch (e) { this._deny(res, e.status || 503, e.message); return }
    const slot = this._pickSlot(body)
    if (!slot) {
      // 1.6.4：把"当前可用哪些 model id"直接告诉调用方，省得反复猜（GGUF 路径 vs 短名）
      const ids = this._advertisedModels()
      this._deny(res, 404, ids.length
        ? 'model is not enabled in the active runtime（可用：' + ids.join(' / ') + '）'
        : 'model is not enabled in the active runtime（当前没有启用的槽位）')
      return
    }
    const ownsState = !this._requests.has(res)
    const state = this._trackRequest(req, res)
    slot.busy += 1
    slot.lastUsed = Date.now()
    let upstream
    let response
    let settled = false
    let activity = null
    const done = () => {
      if (settled) return
      settled = true
      slot.busy = Math.max(0, slot.busy - 1)
      slot.lastUsed = Date.now()
      if (activity) { this._activityEnd(slot, activity); activity = null }
    }
    const cancel = () => {
      upstream?.destroy()
      response?.destroy()
      done()
    }
    res.once('finish', done)
    res.once('close', done)
    state.signal.addEventListener('abort', cancel, { once: true })
    const fail = (e) => {
      if (state.signal.aborted || res.destroyed || res.writableEnded) return
      if (res.headersSent) res.destroy()
      else this._deny(res, e.status || 502, String(e.message || e))
    }
    try {
      /**
       * 1.9.103：**先校验，再拉模型**。
       *
       * 校验放在 ensure() 之后等于没用：一个 messages:[] 的错误请求会先把
       * 33 GB 的模型叫起来（真机：ensure 通过后才 400，白等几十秒、白占 11 GB 显存）。
       * body 在进入 _forward 时已经收齐（chunks），这里先浅解析一次做校验；
       * 下面的改写分支要等 ensure 之后才知道 slot.routerModel，所以还会再解析一次 ——
       * body 通常也就几十 KB，两次 parse 远小于「误拉一个模型」的代价。
       */
      let payload = chunks.length ? Buffer.concat(chunks) : null
      if (payload && payload.length) {
        try {
          const peek = JSON.parse(payload.toString('utf8'))
          if (peek && typeof peek === 'object' && Array.isArray(peek.messages) && peek.messages.length === 0) {
            throw statusError(400, 'messages 不能为空：空对话会让模型自行续写（实测会凭空生成无关内容）')
          }
        } catch (err) {
          const status = Number(err && err.status)
          if (status >= 400 && status < 500) throw err
          /* 非 JSON：交给下面的改写分支按 raw body 原样转发 */
        }
      }
      // 客户端加载期间断开不继续发上游请求；共享启动仍受 starting/generation 保护。
      const ready = await Promise.race([
        this.ensure(slot.id, { selfBusy: 1 }).then(() => true),
        state.finished.then(() => false)
      ])
      if (!ready || state.signal.aborted || res.destroyed || res.writableEnded) return
      /**
       * 1.9.20：router 模式下必须**改写请求体里的 model 字段**。
       *
       * 原因：客户端传的是用户友好的 model id（可能是 `Qwen2.5-1.5B`、
       * 也可能是 `Hy-MT2-1.8B-Q8_0.gguf`、甚至是绝对路径），
       * 而 router 只认它自己 INI 里的**段名**。不改写就会 404
       * `model 'xxx' not found`。
       *
       * 只处理 JSON 请求体；流式上传/非 JSON 原样转发（router 自己也支持）。
       * 改写失败时保留原始 body——让 router 报它自己的错，比在这里吞掉更好排查。
       */
      /**
       * 1.9.30：请求体改写。
       *
       * 两件事分开判断，不要都挂在 `slot.routerModel` 上：
       *   1. model 字段改写 —— 只有 router 模式需要（router 认 INI 段名）；
       *   2. enable_thinking 注入 —— **两种模式都需要**，因为无关路由，
       *      只跟「这个模型是不是 reasoning 模型」有关。
       *
       * 实测（对端 192.168.1.3:47300，Ling-3.0-tiny）：
       *   max_tokens=8/16/24/32/48 → content 恒为 ""，finish_reason=length，
       *                              所有 token 都进了 reasoning_content
       *   max_tokens=512           → content 正常，但要先烧 382 个思考 token
       *   enable_thinking:false    → reasoning 长度 0，content 直接有值，10 token 答完
       *
       * 默认调用拿到空字符串，用户只会以为「模型坏了」。
       * 而 `think` 字段**早就在配置里**（config.mjs SLOT_DEFAULTS.think），
       * 也透传到 provider.mjs，但转发时从来没人用它 —— 这个缺口在这里补上。
       *
       * 1.9.38 改：**默认就注入**，不再只在 `think === false` 时注入。
       *
       * 为什么改：`think` 的默认值是 `true`，而对端四个槽位全是 true，
       * 于是上面这段注入逻辑**一次都没执行过**——修复写了，但是死代码。
       *
       * 而空回答的坑是真实存在的（实测同一个模型）：
       *   max_tokens=100 → content 空，finish_reason=length，100 token 全进思考
       *   max_tokens=800 → content「你好吗」，正常，只用 4 token
       *
       * 调用方按常规设 100，永远拿不到回答，而且 HTTP 200 无任何错误。
       *
       * 现在的规则（三档，优先级从高到低）：
       *   1. 调用方自己传了 `chat_template_kwargs.enable_thinking` → **尊重调用方**，不覆盖；
       *   2. 调用方传了顶层 `enable_thinking` → 搬进 chat_template_kwargs
       *      （实测这个模型只认 kwargs 里的，顶层无效）；
       *   3. 都没传 → 默认补 `enable_thinking: false`。
       *
       * 为什么默认是 false：默认拿到**能用的回答**比默认拿到思考过程更重要。
       * 想要思考的人显式传 true 即可，第 1 条保证了这一点。
       */
      // 注意：这里对**所有** JSON 请求都做改写判断（不再要求 routerModel 或 think===false），
      // 因为「补 enable_thinking:false」是默认行为，与路由模式无关。
      if (payload && payload.length) {
        try {
          const parsed = JSON.parse(payload.toString('utf8'))
          if (parsed && typeof parsed === 'object') {
            // 1.9.103：messages 为空的请求已在 ensure() 之前挡掉（见 _forward 开头）。
            let dirty = false
            if (slot.routerModel && parsed.model !== slot.routerModel) {
              parsed.model = slot.routerModel
              dirty = true
            }
            const reqPathname = String(req.url || '').split('?')[0]
            const isChatPath = reqPathname === '/v1/chat/completions'
            const isOgaSlot = String(slot.backend || '').toLowerCase() === 'amd-hybrid'
            if (isChatPath && !isOgaSlot) {
              const kw = parsed.chat_template_kwargs && typeof parsed.chat_template_kwargs === 'object' && !Array.isArray(parsed.chat_template_kwargs)
                ? parsed.chat_template_kwargs
                : null
              if (slot.think === false) {
                // 槽位被显式要求关闭思考：强制 false，调用方改不了
                if (!kw || kw.enable_thinking !== false) {
                  parsed.chat_template_kwargs = { ...(kw || {}), enable_thinking: false }
                  dirty = true
                }
              } else {
                /**
                 * 默认路径：调用方没表态时补 false。
                 * 调用方显式表态一律尊重——这是关键，否则想用思考能力的人没辙。
                 */
                const callerSaidInKwargs = kw && Object.prototype.hasOwnProperty.call(kw, 'enable_thinking')
                const topLevel = parsed.enable_thinking
                const callerSaidTopLevel = topLevel === true || topLevel === false

                if (callerSaidTopLevel && !callerSaidInKwargs) {
                  // 把顶层搬进 kwargs（这个模型只认 kwargs），保留调用方意图
                  parsed.chat_template_kwargs = { ...(kw || {}), enable_thinking: topLevel }
                  dirty = true
                } else if (!callerSaidInKwargs && !callerSaidTopLevel) {
                  /**
                   * 1.9.129：Strata 槽位不能默认补 false。
                   * Strata 自己的 run config 已经由 `strata launch --thinking on|off` / `--effort` 决定默认思考
                   * （用户面板里的「思考模式」），代理再注入 enable_thinking:false 会把预设直接覆盖掉：
                   * 实测 Strata 直连会流 reasoning_content，经插件代理后却只剩回答。
                   * 所以 Strata 且调用方没表态时「原样放行」，交给 Strata 默认；
                   * slot.think===false 仍走上面的强制关闭，调用方显式 true/false 仍优先。
                   * 其它后端保持原来的默认关闭思考，避免 200+空字符串。
                   */
                  const strataSlot = String(slot.backend || '').startsWith('strata')
                  if (!strataSlot) {
                    parsed.chat_template_kwargs = { ...(kw || {}), enable_thinking: false }
                    dirty = true
                  }
                }
              }
            }
            if (dirty) payload = Buffer.from(JSON.stringify(parsed), 'utf8')
          }
        } catch (err) {
          /**
           * 1.9.103：**校验类错误要往上抛**，不能被「非 JSON」的兜底吞掉。
           *
           * 这里原来是无条件 catch {}，目的是让 /v1/completions 的 raw body 原样转发。
           * 但同一段 try 里现在还有输入校验：抛出的 400 会被静默吃掉，请求继续发往
           * 上游 —— 校验等于没做。只放行非 JSON 解析错误。
           */
          const status = Number(err && err.status)
          if (status >= 400 && status < 500) throw err
          /* 非 JSON（如 /v1/completions 的 raw body）：原样转发 */
        }
      }
      // 1.9.135: phase tracking (prefill / decode) for the sidebar status (statistics only)
      let streamMode = false
      if (payload && payload.length) {
        try { streamMode = JSON.parse(payload.toString('utf8')).stream === true } catch { /* non-JSON body: unknown */ }
      }
      const rSt = slot.routerKey && this._routers ? this._routers.get(slot.routerKey) : null
      const rModelState = rSt && rSt.modelStates instanceof Map ? rSt.modelStates.get(slot.routerModel) : null
      const isRouterLoading = !!(slot.routerKey && slot.routerModel && (rModelState === 'unloaded' || rModelState === 'loading'))
      activity = this._activityStart(slot, streamMode, { loading: isRouterLoading })
      if (isRouterLoading) this._watchRouterLoad(slot, activity)
      const headers = {}
      for (const [hk, hv] of Object.entries(req.headers || {})) {
        const lhk = hk.toLowerCase()
        if (lhk === 'authorization' || lhk === 'cookie' || lhk === 'proxy-authorization'
          || lhk === 'origin' || lhk === 'expect' || lhk === 'connection'
          || lhk === 'keep-alive' || lhk === 'transfer-encoding') continue
        headers[hk] = hv
      }
      headers.host = `127.0.0.1:${slot.port}`
      // 改写后长度变了，必须同步 content-length，否则上游会按旧长度读而截断 body
      if (payload) headers['content-length'] = String(payload.length)
      upstream = http.request({
        host: '127.0.0.1', port: slot.port, path: req.url, method: req.method,
        headers, timeout: 0
      }, (up) => {
        response = up
        /**
         * 1.9.79 修：非 2xx 的响应体是**先缓冲、再发**的（1.9.42）。
         *
         * 缓冲期间如果上游断开/出错，Node 会按注册顺序派发：下面这三个通用监听器
         * 先于非 2xx 分支自己的那个执行，于是 `fail()` 抢先 `_deny(res, 502, ...)`。
         * 等非 2xx 的处理跑起来时 `res.headersSent` 已经是 true，只能 `res.end()` ——
         * 客户端拿不到上游的真实状态码和「model failed to load」原文，
         * 正好把 1.9.42 特意保留的信息吞掉了。
         *
         * 所以缓冲期间置位，让通用监听器退让；由非 2xx 分支把已缓冲的部分发出去。
         */
        let bufferingErrorBody = false
        const failUnlessBuffered = (e) => { if (bufferingErrorBody) return; fail(e) }
        up.on('error', failUnlessBuffered)
        up.on('aborted', () => failUnlessBuffered(new Error('upstream response aborted')))
        up.on('close', () => {
          if (!up.complete) failUnlessBuffered(new Error('upstream response closed before completion'))
        })
        /**
         * 1.9.30：记录该槽位**最近一次上游请求的成败**，供面板如实标出
         * 「加载失败的模型」（对端实测：vision 槽位任何请求都 500
         * `model name=vision failed to load`，但旧面板一片绿，用户点了才发现）。
         *
         * 只记录、不改转发语义：
         *   - 2xx → 清空 lastError（模型恢复了就该消失）；
         *   - 非 2xx → 先记 `{ status, message, at }`，message 从响应体里抽，
         *     抽不到就退回 HTTP statusMessage。
         * 错误体很小（JSON / 一行文本），最多缓 8KB；collector 在 pipe 之后
         * 挂 data 监听，与 pipe 并存，响应照常流式出去，不会吞字节。
         */
        const status = up.statusCode || 502
        if (status >= 200 && status < 300) {
          slot.lastError = null
        } else {
            // 1.9.79：进入「缓冲错误体」模式，让上面的通用 fail 退让（见 2829 附近注释）
            bufferingErrorBody = true
            const entry = { status, message: String(up.statusMessage || '').trim() || 'HTTP ' + status, at: Date.now() }
            slot.lastError = entry
            const limit = 8192
            const parts = []
            let size = 0
            let errorSent = false
            if (state.signal.aborted || res.destroyed || res.writableEnded) { up.destroy(); return }
            /**
             * 第六轮 R6-API-01：非 2xx 响应中途断开也必须按已缓冲字节重算 content-length 后
             * 一次性结束；旧实现直接照抄上游头（content-length 还是完整长度），只发残体会让
             * res.end 因长度不符失败、客户端一直挂到 keep-alive 超时。
             */
            const flushBufferedError = (fallbackMessage = '上游错误响应中途断开') => {
              if (errorSent) return
              errorSent = true
              if (state.signal.aborted || res.destroyed || res.writableEnded) return
              if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
              let outBody = Buffer.concat(parts)
              const headers = { ...(up.headers || {}) }
              for (const key of Object.keys(headers)) {
                const lower = key.toLowerCase()
                if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'content-encoding'
                  || lower.startsWith('access-control-') || lower === 'vary' || lower === 'connection' || lower === 'keep-alive') delete headers[key]
              }
              if (!outBody.length) {
                outBody = Buffer.from(JSON.stringify({ error: { message: fallbackMessage } }), 'utf8')
                headers['content-type'] = 'application/json; charset=utf-8'
              }
              headers['content-length'] = String(Buffer.byteLength(outBody))
              try {
                res.writeHead(status, headers)
                res.end(outBody)
              } catch {
                try { res.destroy() } catch { /* ignore */ }
              }
            }
            /**
             * 1.9.42：错误响应**先缓冲、改写、再发出**，不再直接 pipe。
             *
             * 1.9.41 的教训：增强逻辑写在 `up.on('end')` 里，但那时
             * `res.writeHead()` + `up.pipe(res)` 早已把原始字节发出去了，
             * 客户端永远收不到增强后的内容（对端实测确认：报错纹丝不动）。
             *
             * 只缓冲**非 2xx**：错误体很小（几百字节，已有 8KB 上限），
             * 一次性缓冲没有内存风险。2xx 路径完全不动，仍然纯流式直通
             * ——那才是要保证性能的路径（可能很长的 token 流）。
             */
            up.on('data', (chunk) => {
              if (size >= limit) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
              const room = Math.min(buf.length, limit - size)
              parts.push(buf.subarray(0, Math.max(0, room)))
              size += room
            })
            up.on('error', () => flushBufferedError('upstream error before complete body'))
            up.on('aborted', () => flushBufferedError('upstream response aborted before complete body'))
            up.on('close', () => { if (!up.complete) flushBufferedError('upstream response closed before complete body') })
          up.on('end', () => {
            if (errorSent) return
            const rawBody = Buffer.concat(parts)
            const rawText = rawBody.toString('utf8')

            /**
             * 1.9.42：在把响应发出**之前**改写错误信息。
             *
             * 1.9.41 把增强写在 pipe 之后的 on('end') 里，那时字节早已
             * 发给客户端，等于白改——对端实测：报错完全没变。
             */
            let outBody = rawBody
            const baseMessage = upstreamErrorMessage(rawText, entry.message)
            entry.message = baseMessage
            entry.at = Date.now()

            try {
              if (/fail(?:ed)?\s+to\s+load/i.test(String(baseMessage || ''))) {
                const arch = readGgufArchitecture(slot.model)
                const extra = explainLoadFailure({
                  modelPath: slot.model,
                  architecture: arch,
                  currentBuild: resolveLlamaBuild(this.opts, slot && slot.backend),
                })
                if (arch) entry.architecture = arch
                if (extra) {
                  entry.message = String(baseMessage || '') + ' \u2014 ' + extra
                  /**
                   * 只改 JSON 错误体的 message 字段；非 JSON（纯文本 / SSE）
                   * 一律原样透传——瞎改非 JSON 会让客户端解析崩。
                   */
                  const rewritten = rewriteJsonErrorMessage(rawText, entry.message)
                  if (rewritten) outBody = Buffer.from(rewritten, 'utf8')
                }
              }
            } catch { /* 解释失败不能影响响应：退回原始字节 */ }

            if (state.signal.aborted || res.destroyed || res.writableEnded) return
            errorSent = true
            /**
             * content-length 必须按**改写后**的长度重算。
             * 沿用上游长度会让客户端读到截断的 JSON（或等永远不来的字节）。
             *
             * 1.9.43：还必须删掉 `transfer-encoding: chunked`。
             *
             * 上游（llama-server 的错误响应）通常是 chunked 的。1.9.42 只改了
             * content-length，于是响应头里**同时**出现：
             *
             *     content-length: 241
             *     transfer-encoding: chunked
             *
             * 这两个是互斥的（RFC 9112 §6.3），严格的客户端会直接判定协议错误。
             * 实测（Node undici）：
             *
             *     HTTPParserError: Response does not match the HTTP/1.1 protocol
             *     (Content-Length can't be present with Transfer-Encoding)
             *
             * 也就是说 1.9.42 的改写让**所有错误响应都变成客户端解析失败**——
             * 比看到原文错误糟糕得多。这正是本节开头「改不动就退回原始字节」
             * 那条约束想防的失败模式，只是以协议层的形式出现了。
             *
             * 修法：既然我们已经把 body 完整缓冲成一个 Buffer 再 `res.end()`，
             * 就按定长发送，把 chunked 头删掉。
             */
            const headers = { ...(up.headers || {}) }
            for (const key of Object.keys(headers)) {
              const lower = key.toLowerCase()
              if (lower === 'content-length' || lower === 'transfer-encoding'
                || lower.startsWith('access-control-') || lower === 'vary' || lower === 'connection' || lower === 'keep-alive') delete headers[key]
              if (lower === 'content-encoding' && (size >= limit || outBody !== rawBody)) delete headers[key]
            }
            headers['content-length'] = String(Buffer.byteLength(outBody))
            try {
              res.writeHead(status, headers)
              res.end(outBody)
            } catch {
              try { res.destroy() } catch { /* ignore */ }
            }
          })
          return
        }
        if (state.signal.aborted || res.destroyed || res.writableEnded) { up.destroy(); return }
        if (activity) this._sniffActivity(up, activity, slot)
        try {
          const cleanUpHeaders = {}
          for (const [hk, hv] of Object.entries(up.headers || {})) {
            const lhk = hk.toLowerCase()
            if (lhk.startsWith('access-control-') || lhk === 'vary' || lhk === 'connection' || lhk === 'keep-alive') continue
            cleanUpHeaders[hk] = hv
          }
          res.writeHead(status, cleanUpHeaders)
          up.pipe(res)
        } catch (e) { fail(e); up.destroy() }
      })
      upstream.on('error', (e) => {
        /**
         * 1.9.79 修：**连接级失败必须落到槽位上**，不能只给客户端回一个 502。
         *
         * 两层问题（都会在真机上撞到）：
         *   1. 面板的 lastError 只在**收到响应**时写（见上面 2784 附近），
         *      ECONNREFUSED 走不到那里 —— status() 注释里那句「真死掉时下游请求
         *      会失败并写进 lastError」其实不成立：用户看到的是一片绿 + 每次 502。
         *   2. 外部托管服务（Strata）没有 s.proc，服务被外部停掉 / 崩溃后
         *      s.ready 永远是 true → ensure() 开头直接返回 → 之后**每一次**请求
         *      都打向那个死端口，永不自愈（1.9.73 P0-3 修的是同一类谎报，
         *      只是那次发生在启动竞态上）。
         *
         * 连接级错误是「背后那个服务已经不在了」的最强证据：记 lastError，
         * 并对本插件拉起的外部服务清掉槽位，下一次请求就会重新 external.start()。
         * 不在这里重试：重试会把「服务真的起不来」拖成一次很长的超时。
         */
        if (!state.signal.aborted) {
          const msg = String((e && e.message) || e || '')
          slot.lastError = { status: 502, message: msg || '上游连接失败', at: Date.now() }
          if (slot.externalOwned) {
            this.opts.log(`外部托管引擎 ${slot.id} 连接失败，重置槽位，下次请求重新拉起：${msg}`)
            this._kill(slot)
          } else if (slot.external) {
            this.opts.log(`接管端口槽位 ${slot.id} 连接失败，解除绑定以便下次重新探测/启动：${msg}`)
            this._kill(slot)
          }
        }
        fail(e)
      })
      upstream.end(payload)
    } catch (e) {
      fail(e)
    } finally {
      await state.finished
      done()
      state.signal.removeEventListener('abort', cancel)
      res.off('finish', done)
      res.off('close', done)
      if (!res.writableFinished) cancel()
      if (ownsState) state.release()
    }
  }

  /** 回收所有模型进程（换 exePath 时用），代理本身不关 */
  killAll() {
    for (const s of this.slots.values()) this._kill(s)
    // 1.9.20：router 是共享进程，不挂在任何槽位上，必须单独回收
    for (const key of [...this._routers.keys()]) this._killRouter(key)
  }
}

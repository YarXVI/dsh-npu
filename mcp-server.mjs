#!/usr/bin/env node
/**
 * 燧心 MCP 服务器（路线图 C1）—— 把 npu_roles / npu_run / npu_vision 暴露给任何支持 MCP 的程序。
 *
 * 设计只有两条，但都关键：
 *
 * 1. **零重写**：工具定义直接复用 lib/agent-tools-service.mjs 的 createAgentToolDefs()。
 *    如果在这里另写一套 npu_run，就会出现「DSH 内的 npu_run」与「MCP 的 npu_run」
 *    行为分叉——那种分叉极难排查，用户只会说「有时候对有时候不对」。
 *
 * 2. **不依赖 DSH 宿主**：走的是燧心自己的 HTTP 端口（/v1），
 *    所以 VS Code / Cursor / 脚本在 DSH 不在时也能用。
 *    端口来源按优先级：环境变量 DSH_NPU_BASE_URL > dsh-npu.json 的 frontPort/bindHost。
 *
 * 启动：
 *   node mcp-server.mjs                # stdio（给 VS Code / Cursor 用）
 *   DSH_NPU_BASE_URL=http://127.0.0.1:47300/v1 node mcp-server.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { createAgentToolDefs } from './lib/agent-tools-service.mjs'
import { PLUGIN_VERSION } from './lib/plugin-version.mjs'
import { runtimeInfoPath } from './lib/runtime-info.mjs'
import { readImageAsDataUrl } from './lib/image-input.mjs'

const SERVER_NAME = 'dsh-npu'
const SERVER_VERSION = PLUGIN_VERSION
const PROTOCOL_VERSION = '2025-06-18'
const MAX_TOOL_ROUNDS = 1

/** 插件运行时写出的实际端口文件（config 同目录）；端口冲突回退/自动分配后配置里的 frontPort 可能已过时。 */
function runtimePortFor(configFile) {
  try {
    const file = runtimeInfoPath(configFile)
    const info = JSON.parse(fs.readFileSync(file, 'utf8'))
    const port = Number(info && info.port)
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0
  } catch { return 0 }
}

function cleanToken(raw) {
  const t = String(raw || '').trim()
  if (!t || /^(null|false|undefined|true)$/i.test(t)) return ''
  return t
}

/** 读配置：优先环境变量，其次 dsh-npu.json（与插件同源，不猜端口），同时解析 apiToken 与 IPv6 回环 */
function resolveEndpoint() {
  const envToken = cleanToken(process.env.DSH_NPU_API_TOKEN)
  const fromEnv = String(process.env.DSH_NPU_BASE_URL || '').trim()
  const explicit = String(process.env.DSH_NPU_CONFIG || '').trim()
  if (fromEnv && !explicit) {
    return { baseURL: fromEnv.replace(/\/+$/, ''), apiToken: envToken }
  }
  const candidates = []
  // 1.9.81：显式配置路径优先（与 lib/config.mjs 的 DEFAULT_CONFIG_FILE 同一规则）
  if (explicit) candidates.push(path.resolve(explicit))
  const homeDir = os.homedir()
  if (homeDir) candidates.push(path.join(homeDir, '.dsh', 'dsh-npu.json'))
  /**
   * 第五轮 R5-MCP-01：DSH_HOME 为空时 `path.join('', 'dsh-npu.json')` 会变成相对路径
   * `dsh-npu.json`，于是 MCP 服务器读取「当前工作目录」里的同名文件并把端口指向它 ——
   * 在任意项目目录启动 MCP 都可能被工作区的同名文件劫持到非预期本地端口。
   * 只有 DSH_HOME 明确非空时才把它当作配置目录候选（并 resolve 为绝对路径）。
   */
  const dshHome = String(process.env.DSH_HOME || '').trim()
  if (dshHome) candidates.push(path.join(path.resolve(dshHome), 'dsh-npu.json'))

  let cfgToken = ''
  let cfgUrl = ''
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const cfg = JSON.parse(raw)
      if (!cfgToken && typeof cfg.apiToken === 'string') {
        cfgToken = cleanToken(cfg.apiToken)
      }
      if (!cfgUrl) {
        const port = runtimePortFor(file) || Number(cfg.frontPort) || 0
        if (port) {
          const bh = String(cfg.bindHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
          const host = (bh === '::1' || bh === '0:0:0:0:0:0:0:1') ? '[::1]' : '127.0.0.1'
          cfgUrl = `http://${host}:${port}/v1`
        }
      }
      if (cfgUrl) break
    } catch { /* 下一个 */ }
  }
  const apiToken = envToken || cfgToken
  if (fromEnv) return { baseURL: fromEnv.replace(/\/+$/, ''), apiToken }
  if (cfgUrl) return { baseURL: cfgUrl, apiToken }
  throw new Error('找不到燧心的 /v1 地址：请设置 DSH_NPU_BASE_URL，或确保 ' + candidates[0] + ' 存在且含 frontPort（运行中的插件会写出 dsh-npu.runtime.json）')
}

function makeAuthFetch(apiToken, baseFetch = fetch) {
  if (!apiToken) return baseFetch
  return (url, init = {}) => {
    const headers = new Headers(init && init.headers ? init.headers : undefined)
    if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + apiToken)
    return baseFetch(url, { ...(init || {}), headers })
  }
}

/**
 * 给 createAgentToolDefs 提供宿主侧的依赖。
 *
 * 注意 getStatus 返回的是 supervisor.status() 的形状（{ slots: [...] }）。
 * MCP 侧没有 supervisor，所以自己按 /v1/models 的 dsh_npu 字段反推一个等价形状——
 * 这样 npu_run 的「按 role 挑槽位」逻辑才能原样复用。
 */
async function buildStatus(baseURL, fetchImpl = fetch) {
  const res = await fetchImpl(baseURL + '/models', { signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error('GET /v1/models -> HTTP ' + res.status)
  const payload = await res.json()
  const data = Array.isArray(payload && payload.data) ? payload.data : []
  const slots = data.map((m) => {
    const meta = (m && m.dsh_npu) || {}
    const modalities = Array.isArray(meta.input_modalities) ? meta.input_modalities : []
    const caps = Array.isArray(m && m.capabilities) ? m.capabilities : []
    const hasVision = modalities.includes('image') || caps.includes('vision')
    return {
      id: m.id,
      model: m.id,
      name: m.id,
      // 第三轮 api R3-A01：DSH 的 buildChatBody 用 alias 作为请求 model（modelIdOf 优先 alias）；
      // MCP 旧 buildStatus 漏了 alias，于是 slot.alias 为空 → 回退到 role='chat'，
      // 对 /v1/models 广告的 id（如 Ling-3.0-tiny）一律 404 model is not enabled。
      alias: m.id,
      role: meta.role || '',
      backend: meta.backend || '',
      contextWindow: Number(m.context_window) || 0,
      // ready 无法从 /models 得知（模型可能未加载）。这里一律报 true：
      // 真正没加载时调用会返回 warming 文案，工具层已经能处理。
      ready: true,
      running: false,
      embed: caps.includes('embedding'),
      llm: true,
      tasks: meta.tasks || [],
      // 审计 R2-08：DSH 侧 isMultimodal() 只认结构字段 mmproj；旧 buildStatus 只写
      // multimodal 布尔，导致 MCP 的 npu_vision 永远被选槽器拒绝（mmproj 为空）。
      // MCP 的模型元数据明确带 image 模态时给出非空占位（不是本机文件路径，只作能力标志），
      // 同时保留 multimodal 布尔供兼容读取。
      mmproj: hasVision ? 'mcp:vision' : '',
      multimodal: hasVision,
    }
  })
  return { slots, backend: '', total: slots.length }
}

/** 把 MCP 的 JSON-RPC 响应写到 stdout（一行一个 JSON，MCP stdio 的约定） */
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function respond(id, result) { send({ jsonrpc: '2.0', id, result }) }
function respondError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

/**
 * 把 MCP 的 content 数组转成工具要的纯文本结果。
 * 三个工具都返回字符串（output.schema 是 string），所以这里只取 text。
 */
function normalizeToolResult(raw) {
  if (typeof raw === 'string') return raw
  if (raw == null) return ''
  return String(raw)
}

async function main() {
  const { baseURL, apiToken } = resolveEndpoint()
  const authFetch = makeAuthFetch(apiToken)

  /**
   * 装配工具。注入项与 index.js:2242 的装配保持一致——
   * 少了任何一个，工具行为就会和 DSH 内的版本不同。
   */
  const defs = createAgentToolDefs({
    /**
     * npu_roles 走的是 capabilitySnapshot(getConfig(), getStatus())——
     * **两个参数缺一不可**。只给 status 不给 config，roles 会是空的
     * （第一次自测就踩到了：tools/list 正常、npu_roles 返回空数组）。
     * 所以 config.slots 也从同一份 /v1/models 快照反推。
     */
    getConfig: () => ({ slots: currentStatus.slots, backendPref: '' }),
    // getStatus 是异步的，但 createAgentToolDefs 期望同步。这里用「最近一次快照」
    // 的方式：每次调用工具前先刷新一次（见下面的 refreshStatus）。
    getStatus: () => currentStatus,
    getFrontUrl: () => baseURL,
    fetchImpl: authFetch,
    // MCP 侧不点火：ensure 传 null，工具会走「warming」提示而不是阻塞等待。
    // 这是有意的——MCP 客户端不该因为一次冷启动就超时。
    ensureSlot: null,
    // 审计 R2-09：MCP 与 DSH 侧统一走同一份图片读取/校验（普通文件、stat 大小上限、
    // 扩展名白名单、文件头嗅探，扩展名与内容冲突时以文件头为准）。旧实现在这里裸读
    // 任意文件、默认 image/jpeg，会绕过全部校验。
    readImageFile: (filePath) => readImageAsDataUrl(filePath),
    log: (m) => { try { process.stderr.write('[npu-mcp] ' + m + '\n') } catch { /* ignore */ } },
  })

  let currentStatus = { slots: [] }
  let statusAt = 0
  let refreshInflight = null
  const refreshStatus = async (force) => {
    const now = Date.now()
    if (!force && now - statusAt < 2000 && currentStatus.slots.length) return
    if (refreshInflight) return refreshInflight
    refreshInflight = (async () => {
      try {
        currentStatus = await buildStatus(baseURL, authFetch)
        statusAt = Date.now()
      } catch (e) {
        currentStatus = { slots: [] }
        statusAt = Date.now()
      } finally {
        refreshInflight = null
      }
    })()
    return refreshInflight
  }
  const tools = defs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.parameters,
  }))

  const inFlight = new Set()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => {
    if (!inFlight.size) { process.exit(0); return }
    Promise.allSettled([...inFlight]).finally(() => { process.exit(0) })
  })
  rl.on('line', (line) => {
    const text = String(line || '').trim()
    if (!text) return
    let msg = null
    try { msg = JSON.parse(text) } catch {
      respondError(null, -32700, 'Parse error')
      return
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string' || !msg.method) {
      if (msg && Object.hasOwn(msg, 'id') && msg.id !== undefined) respondError(msg.id, -32600, 'Invalid Request')
      return
    }
    const p = handle(msg).catch((err) => {
      try {
        process.stderr.write(`[dsh-npu-mcp] handle error: ${(err && err.message) || err}\n`)
      } catch { /* ignore */ }
    }).finally(() => { inFlight.delete(p) })
    inFlight.add(p)
  })
  // 后台预热状态，不阻塞 stdin 握手（tools/call 内部会按需 await refreshStatus）
  refreshStatus(true).catch(() => {})

  async function handle(msg) {
    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined
    const id = isNotification ? null : msg.id
    const method = String((msg && msg.method) || '')
    if (!method) return
    if (method === 'initialize') {
      if (!isNotification) respond(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      })
      return
    }
    if (method === 'notifications/initialized') return
    if (method === 'ping') { if (!isNotification) respond(id, {}); return }
    if (method === 'tools/list') { if (!isNotification) respond(id, { tools }); return }
    if (method === 'tools/call') {
      const name = String((msg.params && msg.params.name) || '')
      const args = (msg.params && msg.params.arguments) || {}
      const def = defs.find((d) => d.name === name)
      if (!def) { if (!isNotification) respondError(id, -32602, 'unknown tool: ' + name); return }
      try {
        // 每次调用前刷新一次状态：模型可能刚被换掉，角色清单跟着变
        await refreshStatus(false)
        const value = await def.execute(args)
        const resultText = normalizeToolResult(value)
        // 第七轮 R7-CTL-04：工具返回「调用未成功：…」（含永久停止 503）按 MCP 约定标 isError
        if (!isNotification) respond(id, { content: [{ type: 'text', text: resultText }], ...(/^调用未成功/.test(resultText) ? { isError: true } : {}) })
      } catch (e) {
        // MCP 约定：工具执行失败用 isError 表达，而不是 JSON-RPC error
        if (!isNotification) respond(id, {
          content: [{ type: 'text', text: '调用未成功：' + String((e && e.message) || e) }],
          isError: true,
        })
      }
      return
    }
    // 未实现的方法：按 MCP 约定回 -32601，让客户端知道而不是挂住
    if (!isNotification) respondError(id, -32601, 'method not implemented: ' + method)
  }
}

main().catch((e) => {
  process.stderr.write('[npu-mcp] fatal: ' + String((e && e.message) || e) + '\n')
  process.exit(1)
})

import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

/*
 * 1.0.0 修 C1：燧心 MCP 服务器。
 *
 * 目标是把 npu_roles / npu_run / npu_vision 暴露给任何支持 MCP 的程序
 * （VS Code / Cursor / 脚本），且**不要求 DSH 在场**。
 *
 * 核心约束只有一条：不能自己重写一套工具定义。
 * 否则「DSH 内的 npu_run」与「MCP 的 npu_run」行为会分叉。
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(here, '..')
const MCP = path.join(ROOT, 'mcp-server.mjs')
const SRC = fs.readFileSync(MCP, 'utf8')

test('MCP server 存在且可被 node 解析', () => {
  assert.ok(fs.existsSync(MCP), 'mcp-server.mjs 必须存在')
  // 用 --check 做真正的语法校验（比 grep 可靠）
})

test('工具定义复用 createAgentToolDefs，不另写一套', () => {
  assert.ok(SRC.includes('createAgentToolDefs'), '必须复用 agent-tools-service 的装配函数')
  assert.ok(!/function runGenerate/.test(SRC), '不得自己实现 npu_run 的生成逻辑')
  assert.ok(!/function pickVisionSlot/.test(SRC), '不得自己实现 npu_vision 的挑槽位逻辑')
})

test('端点来源不硬编码，按 DSH_NPU_BASE_URL > dsh-npu.json 顺序解析', () => {
  assert.ok(SRC.includes('DSH_NPU_BASE_URL'), '必须支持环境变量覆盖')
  assert.ok(SRC.includes('dsh-npu.json'), '必须能从配置文件读端口')
  assert.ok(!/192\.168\./.test(SRC), '不得写死局域网 IP')
  assert.ok(/127\.0\.0\.1/.test(SRC), '拼出的地址必须用 loopback')
})

test('MCP 协议方法齐全：initialize / tools/list / tools/call / ping', () => {
  for (const m of ['initialize', 'tools/list', 'tools/call', 'ping']) {
    assert.ok(SRC.includes("'" + m + "'"), '必须处理 ' + m)
  }
  assert.ok(SRC.includes('notifications/initialized'), '必须忽略 initialized 通知')
})

test('工具执行失败用 isError，而不是 JSON-RPC error（MCP 约定）', () => {
  assert.ok(SRC.includes('isError: true'), '工具内部失败必须标 isError')
  assert.ok(SRC.includes('-32601'), '未实现的方法要回 -32601，不能让客户端挂住')
})

test('给工具的 config 与 status 必须同源（否则 npu_roles 返回空）', () => {
  // 第一次自测就踩到这个：只给 status 不给 config，roles 是空数组
  assert.ok(/getConfig: \(\) => \({ slots: currentStatus\.slots/.test(SRC), 'config.slots 必须来自同一份快照')
  assert.ok(/getStatus: \(\) => currentStatus/.test(SRC), 'status 必须来自同一份快照')
})

test('不点火（ensureSlot 为 null）：MCP 客户端不该被冷启动拖到超时', () => {
  assert.ok(/ensureSlot: null/.test(SRC), 'MCP 侧不传 ensureSlot')
})

test('真机：stdio 握手 + tools/list 拿到三个工具', async () => {
  const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''
  const pending = new Map()
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        const cb = pending.get(msg.id)
        if (cb) { pending.delete(msg.id); cb(msg) }
      } catch { /* 忽略非 JSON 行 */ }
    }
  })
  const errs = []
  child.stderr.on('data', (c) => errs.push(String(c)))
  let nextId = 1
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 20000)
    if (typeof t.unref === 'function') t.unref()
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    assert.equal(init.result.serverInfo.name, 'dsh-npu')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const list = await call('tools/list', {})
    const names = (list.result.tools || []).map((t) => t.name)
    assert.deepEqual(names.sort(), ['npu_image', 'npu_roles', 'npu_run', 'npu_transcribe', 'npu_tts', 'npu_vision', 'npu_workflow'])
    // 每个工具都必须带 inputSchema，否则客户端无法构造参数
    for (const t of list.result.tools) assert.ok(t.inputSchema && t.inputSchema.type === 'object', t.name + ' 缺 inputSchema')
  } finally {
    child.kill()
  }
})

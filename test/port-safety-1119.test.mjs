/**
 * 1.9.119：默认端口与端口回退/实际端口发现回归。
 *
 * 背景：52630 落在 Windows 默认动态端口范围（49152–65535），可能被 DSH 宿主 listen(0)、
 * 任意出站连接或系统保留段先占走；supervisor 会回退到随机端口，但 mcp-server 原来只读
 * 配置 frontPort，回退后就会连到旧端口（可能正是占用它的软件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PORT } from '../lib/config.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

test('1.9.119 默认代理端口避开 Windows 动态端口范围，并提供运行态端口文件', () => {
  assert.equal(DEFAULT_PORT, 47300)
  assert.ok(DEFAULT_PORT < 49152 || DEFAULT_PORT > 65535, '默认端口必须在动态范围 49152-65535 之外')
  const client = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.match(client, /frontPort: String\(c\.frontPort == null \? 47300 : c\.frontPort\)/, '前端兜底端口应与后端默认值一致')
  const runtimeInfo = fs.readFileSync(path.join(ROOT, 'lib', 'runtime-info.mjs'), 'utf8')
  assert.match(runtimeInfo, /dsh-npu\.runtime\.json/, 'runtime 文件名只应在 runtime-info.mjs 定义')
  const index = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.match(index, /runtimeInfoPath\(configFile\)/)
  assert.match(index, /writeRuntimeFile\(\)/)
  assert.match(index, /clearRuntimeFile\(\)/)
  const mcp = fs.readFileSync(path.join(ROOT, 'mcp-server.mjs'), 'utf8')
  assert.match(mcp, /runtimeInfoPath\(configFile\)/)
  assert.match(mcp, /runtimePortFor\(file\) \|\| Number\(cfg\.frontPort\)/, 'MCP 应先读运行态端口文件，再退回配置')
})

test('1.9.119 EACCES（Windows 系统保留端口）也回退到系统分配端口', async () => {
  const sup = new NpuSupervisor({ exePath: process.execPath, frontPort: 47300, slots: [], readyTimeoutSec: 5 })
  const calls = []
  const orig = sup._bringUp.bind(sup)
  try {
    sup._bringUp = async (port) => {
      calls.push(port)
      if (port === 47300) {
        const e = new Error('listen EACCES')
        e.code = 'EACCES'
        throw e
      }
      return orig(0)
    }
    const front = await sup.start()
    assert.deepEqual(calls, [47300, 0], 'EACCES 应和 EADDRINUSE 一样只重试一次自动端口')
    assert.notEqual(Number(new URL(front).port), 47300)
  } finally {
    sup.dispose()
  }
})

test('1.9.119 MCP 优先用运行态端口文件（配置 frontPort=0 或冲突回退时也能找到实际端口）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-mcp-port-'))
  const cfgFile = path.join(tmp, 'dsh-npu.json')
  fs.writeFileSync(cfgFile, JSON.stringify({ frontPort: 0 }), 'utf8')
  let hits = 0
  const srv = http.createServer((req, res) => {
    if (String(req.url || '').endsWith('/models')) hits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [] }))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const actualPort = srv.address().port
  fs.writeFileSync(path.join(tmp, 'dsh-npu.runtime.json'), JSON.stringify({
    port: actualPort, front: 'http://127.0.0.1:' + actualPort + '/v1',
  }), 'utf8')
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, DSH_NPU_CONFIG: cfgFile, DSH_NPU_BASE_URL: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  try {
    const deadline = Date.now() + 8000
    while (hits === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    assert.ok(hits > 0, 'MCP 启动时应请求运行态端口上的 /models')
  } finally {
    child.kill()
    await new Promise((resolve) => srv.close(resolve))
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

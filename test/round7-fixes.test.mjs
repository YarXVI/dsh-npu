/**
 * 第七轮 Lead 直接审查修复回归（R7-LEAD-01..02）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { BackendService } from '../lib/backend-service.mjs'
import { startupArgsFile, argsForSlot } from '../lib/startup-args.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-flm.mjs')
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('R7-LEAD-01：argsForSlot 已替换的参数在 _spawn 不再二次展开，模型路径字面 {port}/{ctx} 保留', async () => {
  const root = tmp('dnp-r7-args-')
  const sup = new NpuSupervisor({
    exePath: process.execPath,
    frontPort: 0,
    readyTimeoutSec: 20,
    argsFor: argsForSlot(root),
    slots: [{ id: 'chat', backend: 'flm', model: 'C:/models/model{port}{ctx}.gguf', contextWindow: 4096, idleSec: 0, args: [] }],
  })
  try {
    fs.mkdirSync(path.join(root, 'frameworks'), { recursive: true })
    fs.writeFileSync(startupArgsFile(root), JSON.stringify({
      flm: { args: [fake, '--model', '{model}', '--port', '{port}', '--ctx-len', '{ctx}'] },
    }))
    const slot = { backend: 'flm', model: 'C:/models/model{port}{ctx}.gguf', port: 50001, contextWindow: 4096 }
    const direct = argsForSlot(root)(slot)
    assert.equal(direct.__preSubstituted, true, 'argsForSlot 输出应带已单次替换标记')
    assert.ok(direct.includes('C:/models/model{port}{ctx}.gguf'), 'argsForSlot 单次替换不得改写路径字面占位符')
    const front = await sup.start()
    try {
      const r = await fetch(front + '/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'C:/models/model{port}{ctx}.gguf', messages: [{ role: 'user', content: 'ping' }] }),
      })
      assert.equal(r.status, 200)
      const j = await r.json()
      assert.equal(j.choices[0].message.content, 'pong:C:/models/model{port}{ctx}.gguf', 'spawn 不得二次替换模型路径里的字面占位符')
    } finally { try { await sup.dispose() } catch { /* ignore */ } }
  } finally { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } }
})

test('R7-LEAD-02：deviceInventory 并发冷探测单飞；失效后旧探测晚到不得覆盖新缓存', async () => {
  const root = tmp('dnp-r7-dev-')
  const EXE = {
    'llamacpp-vulkan': 'D:/fake/llamacpp-vulkan/llama-server.exe',
    'llamacpp-rocm': 'D:/fake/llamacpp-rocm/llama-server.exe',
    'llamacpp-cuda': 'D:/fake/llamacpp-cuda/llama-server.exe',
  }
  const watcher = setInterval(() => {}, 1000)
  watcher.unref()
  try {
    // 1) 并发冷探测只跑一轮（3 个后端各一次 probe，而不是两轮 6 次）
    let probes = 0
    const svcA = new BackendService({
      root,
      inject: {
        installed: (_r, id) => EXE[id] || null,
        probeDevices: async () => { probes += 1; await new Promise((r) => setTimeout(r, 15)); return { ok: true, devices: ['Vulkan0 A (1 MiB)', 'HIP0 A (1 MiB)', 'CUDA0 A (1 MiB)'] } },
      },
    })
    const [a, b] = await Promise.all([svcA.deviceInventory(), svcA.deviceInventory()])
    assert.equal(probes, 3, '并发冷探测应共享同一轮设备探测')
    assert.equal(a.cached, false); assert.equal(b.cached, false)
    assert.deepEqual(a.inventory, b.inventory)

    // 2) 失效期间旧探测仍在跑：旧结果不能覆盖已经完成的新一轮缓存/落盘
    const root2 = tmp('dnp-r7-dev2-')
    try {
      let blockFirst = true
      let releaseOld = null
      let oldStartedResolve = null
      const oldStarted = new Promise((r) => { oldStartedResolve = r })
      const svc = new BackendService({
        root: root2,
        inject: {
          installed: (_r, id) => EXE[id] || null,
          probeDevices: async () => {
            if (blockFirst) {
              blockFirst = false
              oldStartedResolve()
              await new Promise((r) => { releaseOld = r })
              return { ok: true, devices: ['Vulkan0 OLD-GPU (1 MiB)', 'HIP0 OLD-GPU (1 MiB)', 'CUDA0 OLD-GPU (1 MiB)'] }
            }
            return { ok: true, devices: ['Vulkan0 NEW-GPU (1 MiB)', 'HIP0 NEW-GPU (1 MiB)', 'CUDA0 NEW-GPU (1 MiB)'] }
          },
        },
      })
      const pOld = svc.deviceInventory()
      await oldStarted
      svc.invalidateHardware()
      const fresh = await svc.deviceInventory({ force: true })
      assert.ok(JSON.stringify(fresh.inventory).includes('NEW-GPU'))
      releaseOld()
      await pOld
      const next = await svc.deviceInventory()
      assert.equal(next.cached, true)
      assert.ok(JSON.stringify(next.inventory).includes('NEW-GPU'), '旧探测晚到不得覆盖新缓存')
      assert.ok(!JSON.stringify(next.inventory).includes('OLD-GPU'))
      const disk = JSON.parse(fs.readFileSync(path.join(root2, '.cache', 'devices.json'), 'utf8'))
      assert.ok(JSON.stringify(disk.inventory || disk).includes('NEW-GPU'), '旧探测晚到不得覆盖新落盘缓存')
    } finally { fs.rmSync(root2, { recursive: true, force: true }) }
  } finally { clearInterval(watcher); fs.rmSync(root, { recursive: true, force: true }) }
})

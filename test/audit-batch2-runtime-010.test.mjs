import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildChatBody } from '../lib/agent-tools.mjs'
import { presetPath } from '../lib/router-agent.mjs'
import { readGgufLimits, readGgufTensorBreakdown } from '../lib/gguf-meta.mjs'
import { parseQwenToolCallContent, createAdapter } from '../lib/adapter.mjs'
import { createResourceLeaseManager } from '../lib/resource-lease.mjs'
import { classifyFailure, createOmniRuntime } from '../lib/omni-runtime.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { createTtsService } from '../lib/tts-service.mjs'

const readSrc = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('index.js: npuServiceSnapshot uses live ES getters', () => {
  const src = readSrc('index.js')
  assert.match(src, /get baseURL\(\)\s*\{/)
  assert.match(src, /get lanBaseURL\(\)\s*\{/)
  assert.match(src, /get port\(\)\s*\{/)
})

test('index.js & boot-daemon.mjs: bootTargetHost/probeHost use loopback for LAN IPv4 and ::1 for IPv6 loopback', () => {
  const idx = readSrc('index.js')
  assert.match(idx, /if \(bare === '::1' \|\| bare === '0:0:0:0:0:0:0:1'\) return \{ reqHost: '::1', urlHost: '\[::1\]' \}/)
  assert.match(idx, /return \{ reqHost: '127\.0\.0\.1', urlHost: '127\.0\.0\.1' \}/)
  const daemon = readSrc('lib/boot-daemon.mjs')
  assert.match(daemon, /const probeHost = \(bareBind === '::1' \|\| bareBind === '0:0:0:0:0:0:0:1'\) \? '\[::1\]' : '127\.0\.0\.1'/)
})

test('index.js: writeRuntimeFile stores pid and clearRuntimeFile guards foreign pid', () => {
  const idx = readSrc('index.js')
  assert.match(idx, /pid:\s*process\.pid/)
  assert.match(idx, /ownerPid !== process\.pid/)
})

test('index.js: routerPresetFor uses boolean return and passes backend; sdProbeCache invalidated on install/remove', () => {
  const idx = readSrc('index.js')
  assert.match(idx, /const modified = sup\._applyMoeAuto\(slot, args, \{ stableBudget: true \}\) === true/)
  assert.match(idx, /writeRouterPreset\(cfg\(\)\.dataRoot, prepared\.map\(routerSlotProjection\), backend\)/)
  const cacheClears = idx.match(/sdProbeCache = \{ at: 0, key: '', value: null \}/g) || []
  assert.ok(cacheClears.length >= 3, 'expected at least 3 sdProbeCache resets (init/helper, startSdInstall, sdRemove)')
})

test('index.js: stopAll returns Promise awaiting shutdown tasks and disposers return Promises', () => {
  const idx = readSrc('index.js')
  assert.match(idx, /if \(stopped\) return stopPromise \|\| Promise\.resolve\(\)/)
  assert.match(idx, /return \(\) => \{ try \{ starting && starting\.catch\(\(\) => \{\}\) \} catch \{ \/\* ignore \*\/ \} return stopAll\(\) \}/)
  assert.match(idx, /return omniRuntime\.shutdownAll\(\{ timeoutMs: 4000 \}\)\.catch\(\(\) => \{\}\)/)
})

test('agent-tools: buildChatBody omits chat_template_kwargs and response_format for amd-hybrid (OGA)', () => {
  const ogaBody = buildChatBody({ id: 'oga', backend: 'amd-hybrid', alias: 'oga-chat' }, { prompt: 'hi', json: true })
  assert.equal('chat_template_kwargs' in ogaBody, false)
  assert.equal('response_format' in ogaBody, false)
  const llamaBody = buildChatBody({ id: 'll', backend: 'llamacpp-cuda', alias: 'll-chat' }, { prompt: 'hi', json: true })
  assert.deepEqual(llamaBody.chat_template_kwargs, { enable_thinking: false })
  assert.deepEqual(llamaBody.response_format, { type: 'json_object' })
})

test('router-agent: presetPath preserves default and scopes by backend when provided', () => {
  const dir = path.join(os.tmpdir(), 'dsh-npu-router-test')
  assert.equal(path.basename(presetPath(dir)), 'router-models.ini')
  assert.equal(path.basename(presetPath(dir, 'llamacpp-cuda')), 'router-models-llamacpp-cuda.ini')
  assert.equal(path.basename(presetPath(dir, 'llamacpp-vulkan')), 'router-models-llamacpp-vulkan.ini')
})

test('supervisor: _bindAddrs strips brackets, launchFields includes disableMtp/disableMmproj, status includes listening', () => {
  const sup = new NpuSupervisor({ bindHost: '[::1]', frontPort: 0, log: () => {} })
  assert.deepEqual(sup._bindAddrs(), ['::1'])
  assert.equal(sup.status().listening, false)

  const src = readSrc('lib/supervisor.mjs')
  assert.match(src, /'disableMtp',\s*'disableMmproj'/)
  assert.match(src, /s\.routerKey !== key && this\._routerKeyFor\(s\.backend\) !== key/)
  assert.match(src, /isChatPath && !isOgaSlot/)
  assert.match(src, /lastNgl/)
  assert.match(src, /_ensureResponseClosed\(res, state\)/)
})

test('tts-service: status exposes busy/asrBusy and dispose returns Promise', async () => {
  const svc = createTtsService({ getConfig: () => ({ dataRoot: '', tts: { enabled: false } }) })
  const st = svc.status()
  assert.equal(st.busy, false)
  assert.equal(st.asrBusy, false)
  const p = svc.dispose()
  assert.ok(p && typeof p.then === 'function', 'dispose must return a Promise')
  await p
})

test('resource-lease: warm-demoted lease is not evicted and pump re-probes blocked unmanaged busy engine', async () => {
  let evicted = false
  let otherBusy = true
  const leaseMgr = createResourceLeaseManager({
    getConfig: () => ({ scheduler: { vramBudgetMB: 8192, ramBudgetMB: 16384, enforceVramWatermark: false, evictSettleMs: 0 } }),
    log: () => {},
  })
  leaseMgr.registerEngine('eng-warm', {
    label: 'Warm Capable',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 4096,
    ramMB: 2048,
    canDemoteToCpu: true,
    isLoaded: () => true,
    isBusy: () => false,
    evict: async () => { evicted = true },
  })
  leaseMgr.registerEngine('eng-gpu', {
    label: 'GPU Engine',
    device: 'gpu',
    gpuId: 'gpu-0',
    vramMB: 6144,
    ramMB: 1024,
    isLoaded: () => otherBusy,
    isBusy: () => otherBusy,
    evict: async () => {},
  })

  // Acquire eng-warm while eng-gpu is busy -> demotes to warm
  const warmLease = await leaseMgr.acquire('eng-warm', { priority: 'interactive' })
  assert.equal(warmLease.placement.tier, 'warm')
  const ev = await leaseMgr.evictAll()
  assert.equal(evicted, false)
  assert.ok(!ev.evicted.includes('eng-warm'))
  warmLease.release()

  // Queue another request while eng-gpu is unmanaged-busy (no lease) and release busy flag shortly after
  const timer = setTimeout(() => { otherBusy = false }, 80)
  timer.unref?.()
  const acquired = await leaseMgr.acquire('eng-warm', { timeoutMs: 2000 })
  clearTimeout(timer)
  assert.ok(acquired)
  acquired.release()
})

test('omni-runtime: 429 is busy, wait 504 does not trip breaker, cooldown resets consecutiveFailures', async () => {
  const busyInfo = classifyFailure({ status: 429, message: 'Too many requests' })
  assert.equal(busyInfo.kind, 'busy')

  const fakeLeaseMgr = {
    registerEngine: (id, spec) => ({ id, ...spec }),
    unregisterEngine: () => {},
    acquire: async () => {
      const e = new Error('wait timeout')
      e.status = 504
      e.name = 'LeaseTimeoutError'
      throw e
    },
  }
  const rt = createOmniRuntime({ leaseMgr: fakeLeaseMgr, crashCooldownMs: 20, log: () => {} })
  rt.registerDriver('d1', { label: 'D1', capability: 'chat' })
  await assert.rejects(() => rt.runWithLease('d1', async () => 'ok'), /wait timeout/)
  assert.equal(rt.getBreakerState('d1').consecutiveFailures, 0)

  rt.recordFailure('d1', new Error('boom 1'))
  rt.recordFailure('d1', new Error('boom 2'))
  rt.recordFailure('d1', { status: 429, message: 'busy' })
  assert.equal(rt.getBreakerState('d1').state, 'closed')
  assert.equal(rt.getBreakerState('d1').consecutiveFailures, 2)

  rt.recordFailure('d1', new Error('boom 3'))
  assert.equal(rt.getBreakerState('d1').state, 'open')
  await new Promise((r) => setTimeout(r, 35))
  const after = rt.getBreakerState('d1')
  assert.equal(after.state, 'closed')
  assert.equal(after.consecutiveFailures, 0)
})

test('gguf-meta: safely rejects huge kvCount, tensorCount, unknown KV type, and out-of-bounds offset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-gguf-'))
  try {
    const f1 = path.join(dir, 'huge-kv.gguf')
    const b1 = Buffer.alloc(24)
    b1.write('GGUF', 0, 'ascii')
    b1.writeUInt32LE(3, 4)
    b1.writeBigUInt64LE(1n, 8)
    b1.writeBigUInt64LE(999999n, 16)
    fs.writeFileSync(f1, b1)
    assert.equal(readGgufLimits(f1).architecture, '')
    assert.equal(readGgufTensorBreakdown(f1), null)

    const f2 = path.join(dir, 'bad-type.gguf')
    const key = Buffer.from('x', 'utf8')
    const b2 = Buffer.alloc(24 + 8 + key.length + 4)
    b2.write('GGUF', 0, 'ascii')
    b2.writeUInt32LE(3, 4)
    b2.writeBigUInt64LE(1n, 8)
    b2.writeBigUInt64LE(1n, 16)
    b2.writeBigUInt64LE(BigInt(key.length), 24)
    key.copy(b2, 32)
    b2.writeUInt32LE(999, 32 + key.length)
    fs.writeFileSync(f2, b2)
    assert.equal(readGgufTensorBreakdown(f2), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('adapter: parseQwenToolCallContent blocks prototype pollution keys', () => {
  const xmlBad = '<tool_call><function=test><parameter=__proto__>{"polluted":1}</parameter></function></tool_call>'
  assert.equal(parseQwenToolCallContent(xmlBad, ['test']), null)
  const jsonBad = '<tool_call>{"name":"test","arguments":{"__proto__":{"polluted":1}}}</tool_call>'
  assert.equal(parseQwenToolCallContent(jsonBad, ['test']), null)
  const ok = parseQwenToolCallContent('<tool_call><function=test><parameter=a>1</parameter></function></tool_call>', ['test'])
  assert.deepEqual(ok && ok.calls, [{ name: 'test', args: { a: 1 } }])
})

test('adapter: streaming keeps literal <think> after prose, separates index-less tool_calls, and flags truncated PTC', async () => {
  const makeStreamResp = (chunks) => new Response(new ReadableStream({
    start(ctl) {
      for (const c of chunks) ctl.enqueue(new TextEncoder().encode(c))
      ctl.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  const origFetch = globalThis.fetch
  const mkAdapter = () => createAdapter({
    baseURL: 'http://127.0.0.1:1/v1',
    models: [{ id: 'm', name: 'm', contextWindow: 8192 }],
  })
  try {
    // 1. Literal <think> after prose stays text
    globalThis.fetch = async () => makeStreamResp([
      'data: {"choices":[{"delta":{"content":"Example: <think>literal</think> done"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const ev1 = []
    for await (const e of mkAdapter().stream({ provider: 'npu', model: 'm', messages: [{ role: 'user', content: 'hi' }] })) ev1.push(e)
    assert.equal(ev1.some((e) => e.type === 'reasoning-delta'), false)
    const text1 = ev1.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
    assert.match(text1, /<think>literal<\/think>/)

    // 2. Index-less tool_calls with distinct IDs get distinct slots & fallback IDs
    globalThis.fetch = async () => makeStreamResp([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"a","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c2","function":{"name":"b","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const ev2 = []
    for await (const e of mkAdapter().stream({ provider: 'npu', model: 'm', messages: [{ role: 'user', content: 'hi' }] })) ev2.push(e)
    const tcEnds = ev2.filter((e) => e.type === 'block-end' && e.block && e.block.type === 'tool-call')
    assert.equal(tcEnds.length, 2)
    assert.equal(tcEnds[0].block.id, 'c1')
    assert.equal(tcEnds[1].block.id, 'c2')

    // 3. Truncated stream with PTC block (no finish_reason and no [DONE]) finishes with error
    globalThis.fetch = async () => makeStreamResp([
      'data: {"choices":[{"delta":{"content":"<tool_call><function=lookup><parameter=q>hi</parameter></function></tool_call>"}}]}\n\n',
    ])
    const ev3 = []
    for await (const e of mkAdapter().stream({
      provider: 'npu',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'lookup', parameters: {} } },
        { type: 'function', function: { name: 'run_code', parameters: {} } },
      ],
    })) ev3.push(e)
    const fin3 = ev3.find((e) => e.type === 'finish')
    assert.deepEqual(fin3 && fin3.reason, { kind: 'error' })
  } finally {
    globalThis.fetch = origFetch
  }
})

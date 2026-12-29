/**
 * Regression tests for the 2026-12-24 large-scale bug audit of dsh-npu.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { presetToArgs } from '../lib/slot-params.mjs'
import { findSiblingMtp, tidyModsDir, rewriteModsPath } from '../lib/mods.mjs'
import { planMoeOffload } from '../lib/moe-plan.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { createAdapter } from '../lib/adapter.mjs'
import { createCached } from '../lib/cache.mjs'
import { readImageAsDataUrl } from '../lib/image-input.mjs'
import { isOwnManagedBuildPath } from '../lib/select.mjs'
import { normalizeConfig, applyPatch } from '../lib/config.mjs'
import { compareBinding } from '../lib/devices.mjs'
import { withMirror } from '../lib/framework-update.mjs'
import { parseWindowsGpuSnapshots } from '../lib/load-monitor.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('presetToArgs emits valueless boolean flags for jinja and no-context-shift', () => {
  assert.deepEqual(presetToArgs({ jinja: 'true' }), ['--jinja'])
  assert.deepEqual(presetToArgs({ jinja: 'false' }), ['--no-jinja'])
  assert.deepEqual(presetToArgs({ 'no-context-shift': 'true' }), ['--no-context-shift'])
  assert.deepEqual(presetToArgs({ 'no-context-shift': 'false' }), ['--context-shift'])
  assert.deepEqual(presetToArgs({ temp: '0.7', jinja: 'true' }), ['--temp', '0.7', '--jinja'])
})

test('findSiblingMtp isolates unrelated MTP files in multi-model loose directory', () => {
  const dir = makeTmpDir('dsh-npu-mtp-')
  try {
    const llama = path.join(dir, 'Llama-3-8B-Q4_K_M.gguf')
    const qwen = path.join(dir, 'Qwen4-35B-Q4_K_M.gguf')
    const qwenMtp = path.join(dir, 'mtp-Qwen4-35B-Q4_K_M.gguf')
    fs.writeFileSync(llama, 'x')
    fs.writeFileSync(qwen, 'x')
    fs.writeFileSync(qwenMtp, 'x')

    assert.equal(findSiblingMtp(llama), '')
    assert.equal(findSiblingMtp(qwen), qwenMtp)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('tidyModsDir and rewriteModsPath preserve Mods/TTS and Mods/ASR', () => {
  const root = makeTmpDir('dsh-npu-mods-')
  try {
    const mods = path.join(root, 'Mods')
    fs.mkdirSync(path.join(mods, 'TTS'), { recursive: true })
    fs.mkdirSync(path.join(mods, 'ASR'), { recursive: true })
    fs.mkdirSync(path.join(mods, 'empty-orphan'), { recursive: true })

    const res = tidyModsDir(mods, { dataRoot: root, dryRun: true })
    assert.deepEqual(res.moved.map((m) => m.name), ['empty-orphan'])

    const ttsPath = path.join(root, 'Mods', 'TTS', 'model.onnx')
    const asrPath = path.join(root, 'Mods', 'ASR', 'sense.onnx')
    assert.equal(rewriteModsPath(ttsPath, root), ttsPath)
    assert.equal(rewriteModsPath(asrPath, root), asrPath)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planMoeOffload handles 1.00x-1.05x headroom band without negative needMB', () => {
  const plan = planMoeOffload({
    freeMB: 10200,
    totalMB: 12000,
    marginIncluded: true,
    extraMB: 0,
    contextWindow: 0,
    blockCount: 20,
    expertCount: 8,
    denseMB: 2000,
    expertMB: 8000,
    modelMB: 10000,
  })
  // budget = 10200, effectiveModelMB = 10000, targetMB = 10500 => n = 1, not negative
  assert.equal(plan.fit, false)
  assert.equal(plan.cpuMoe, false)
  assert.equal(plan.nCpuMoe, 1)
  assert.match(plan.reason, /目标余量 10500MB/)
})

test('buildPresetIni rejects mangled unknown short flags, preserves -c, blocks -m=', () => {
  const built = buildPresetIni([{
    id: 's1',
    model: 'D:/models/qwen.gguf',
    alias: 'chat',
    extraArgs: ['-hf', 'foo', '-cnv', '-mlock', '-c', '16384', '-m=D:/evil.gguf'],
  }])
  assert.doesNotMatch(built.text, /^help\s*=/m)
  assert.doesNotMatch(built.text, /^ctx-size\s*=\s*nv/m)
  assert.doesNotMatch(built.text, /^model\s*=\s*lock/m)
  assert.doesNotMatch(built.text, /evil\.gguf/i)
  assert.match(built.text, /^ctx-size\s*=\s*16384/m)
  assert.ok(built.unknownShort.includes('-hf'))
  assert.ok(built.unknownShort.includes('-cnv'))
  assert.ok(built.unknownShort.includes('-mlock'))
})

test('adapter throws on mid-stream SSE error frame instead of finishing stop', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    const payload = 'data: {"error":{"message":"exceed_context_size_error"}}\n\ndata: [DONE]\n\n'
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(payload))
        c.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const adapter = createAdapter({
      baseURL: 'http://127.0.0.1:9999/v1',
      models: [{ id: 'chat' }],
    })
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream({
        model: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
      })) { /* consume */ }
    }, /exceed_context_size_error/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('adapter JSON fallback skips block-end on malformed tool_calls arguments', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'foo', arguments: '{bad json' } }],
      },
      finish_reason: 'tool_calls',
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const adapter = createAdapter({
      baseURL: 'http://127.0.0.1:9999/v1',
      models: [{ id: 'chat' }],
    })
    const events = []
    for await (const ev of adapter.stream({
      model: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
    })) events.push(ev)
    assert.equal(events.some((e) => e.type === 'block-end' && e.block?.type === 'tool-call'), false)
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'error' } })
  } finally {
    globalThis.fetch = origFetch
  }
})

test('cache.mjs get({ force: true }) does not reuse force:false inflight and stale() bumps generation', async () => {
  let calls = 0
  let resolveFirst
  const c = createCached(async ({ force }) => {
    calls += 1
    if (calls === 1) {
      return new Promise((r) => { resolveFirst = r })
    }
    return { call: calls, force }
  }, { ttlMs: 10000 })

  const p1 = c.get({ force: false })
  await Promise.resolve()
  const p2 = c.get({ force: true })
  await Promise.resolve()
  assert.equal(calls, 2)
  const r2 = await p2
  assert.deepEqual(r2, { call: 2, force: true })
  resolveFirst({ call: 1, force: false })
  await p1
  c.stale()
  assert.equal(c.generation(), 1)
})

test('readImageAsDataUrl rejects Windows UNC and device paths', () => {
  assert.throws(() => readImageAsDataUrl('\\\\attacker\\share\\x.png'), /UNC|设备/)
  assert.throws(() => readImageAsDataUrl('//attacker/share/x.png'), /UNC|设备/)
})

test('isOwnManagedBuildPath is case-insensitive on Windows', () => {
  if (process.platform !== 'win32') return
  assert.equal(
    isOwnManagedBuildPath('D:\\Data\\Runtimes\\llamacpp-vulkan-b1234\\llama-server.exe', 'llamacpp-vulkan', 'd:\\data\\runtimes'),
    true,
  )
})

test('config.mjs sanitizes tts.runtimeExe, validates updateMirror, and merges partial patches', () => {
  const n = normalizeConfig({
    tts: { runtimeExe: 'C:\\Windows\\System32\\cmd.exe' },
    updateMirror: 'https://127.0.0.1:8443/',
  })
  assert.equal(n.config.tts.runtimeExe, '')
  assert.equal(n.config.updateMirror, '')
  assert.ok(n.warnings.length >= 2)

  const patched = applyPatch(
    {
      tts: { enabled: false, alias: 'my-tts', keepLoaded: true, tasks: ['tts'] },
      lazyLoad: { enabled: true, minFreeVramMB: 2048 },
      dualEngine: { enabled: true, utilityBackend: 'llamacpp-vulkan', utilityCpuOnly: false },
      deviceBinding: { strata: '0', 'llamacpp-cuda': '1' },
    },
    {
      tts: { enabled: true },
      lazyLoad: { minFreeVramMB: 4096 },
      dualEngine: { utilityCpuOnly: true },
      deviceBinding: { strata: '1' },
    },
  )
  assert.equal(patched.tts.alias, 'my-tts')
  assert.equal(patched.tts.keepLoaded, true)
  assert.equal(patched.tts.enabled, true)
  assert.equal(patched.lazyLoad.enabled, true)
  assert.equal(patched.lazyLoad.minFreeVramMB, 4096)
  assert.equal(patched.dualEngine.utilityBackend, 'llamacpp-vulkan')
  assert.equal(patched.dualEngine.utilityCpuOnly, true)
  assert.equal(patched.deviceBinding['llamacpp-cuda'], '1')
  assert.equal(patched.deviceBinding.strata, '1')
})

test('compareBinding parses multi-device strings without explicit backend hint', () => {
  const ok = compareBinding('Vulkan0,Vulkan1', { devices: ['Vulkan0', 'Vulkan1'] })
  assert.notEqual(ok.reason?.includes('无法识别'), true)

  const mixed = compareBinding('Vulkan0,CUDA1', { devices: ['Vulkan0', 'CUDA1'] })
  assert.equal(mixed.ok, null)
})

test('withMirror rejects private/loopback mirror URLs', () => {
  const out = withMirror('https://github.com/ggml-org/llama.cpp/releases/latest', 'https://127.0.0.1:8443/')
  assert.ok(!out.includes('127.0.0.1'))
})

test('parseWindowsGpuSnapshots reports 0 instead of null for idle adapters when engine samples exist', () => {
  const out = parseWindowsGpuSnapshots(JSON.stringify({
    eng: [{ InstanceName: 'pid_1_luid_0x00000000_0x0000abcd_phys_0_eng_0_engtype_3D', CookedValue: 15 }],
    mem: [
      { InstanceName: 'luid_0x00000000_0x0000abcd_phys_0', CookedValue: 2 * 1024 * 1024 * 1024 },
      { InstanceName: 'luid_0x00000000_0x0000ef01_phys_0', CookedValue: 512 * 1024 * 1024 },
    ],
  }))
  const idle = out.find((g) => g.luid.includes('ef01'))
  assert.ok(idle)
  assert.equal(idle.util, 0)
})

test('ui-src/modals.js has no undefined physGpus reference and ui-src/utils.js returns running/label from strataUpdateDisplay', () => {
  const modalsSrc = fs.readFileSync(path.resolve('ui-src/modals.js'), 'utf8')
  const v4Start = modalsSrc.indexOf('function renderV4Modals')
  const v4Body = v4Start >= 0 ? modalsSrc.slice(v4Start) : modalsSrc
  assert.equal(/\bphysGpus\b(?!\s*:)/.test(v4Body), false)
  assert.match(v4Body, /addPhysGpus/)

  const utilsSrc = fs.readFileSync(path.resolve('ui-src/utils.js'), 'utf8')
  assert.match(utilsSrc, /return\s*\{\s*running:\s*st\.state\s*===\s*'running',\s*label:\s*stage,\s*percent,\s*stage(?:,\s*error)?\s*\}/)
})

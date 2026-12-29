import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { findSiblingMmproj, findSiblingMtp, isSiblingShardOf, looksLikeMtpName } from '../lib/mods.mjs'
import { readGgufTensorBreakdown, DIFFUSION_ARCH_RE } from '../lib/gguf-meta.mjs'
import { planDenseOffload } from '../lib/moe-plan.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import {
  detectModelModality,
  selectOptimalBackend,
  detectSpecialOptions,
  computeSmartDefaults,
} from '../lib/omni-autopilot.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/** 构造一个最小合法 GGUF 文件用于单测 readGgufTensorBreakdown */
function writeTinyGguf(filePath, tensors) {
  const parts = []
  const pushStr = (s) => {
    const b = Buffer.from(s, 'utf8')
    const len = Buffer.alloc(8)
    len.writeBigUInt64LE(BigInt(b.length), 0)
    parts.push(len, b)
  }
  const hdr = Buffer.alloc(24)
  hdr.write('GGUF', 0, 'ascii')
  hdr.writeUInt32LE(3, 4) // version 3
  hdr.writeBigUInt64LE(BigInt(tensors.length), 8)
  hdr.writeBigUInt64LE(0n, 16) // kvCount = 0
  parts.push(hdr)

  let curOffset = 0
  const payloadParts = []
  for (const t of tensors) {
    pushStr(t.name)
    const nd = Buffer.alloc(4)
    nd.writeUInt32LE(1, 0)
    const dim = Buffer.alloc(8)
    dim.writeBigUInt64LE(BigInt(Math.max(1, t.bytes)), 0)
    const type = Buffer.alloc(4)
    type.writeUInt32LE(0, 0)
    const off = Buffer.alloc(8)
    off.writeBigUInt64LE(BigInt(curOffset), 0)
    parts.push(nd, dim, type, off)
    payloadParts.push(Buffer.alloc(t.bytes))
    curOffset += t.bytes
  }
  const metaBuf = Buffer.concat(parts)
  const pad = (32 - (metaBuf.length % 32)) % 32
  fs.writeFileSync(filePath, Buffer.concat([metaBuf, Buffer.alloc(pad), ...payloadParts]))
}

test('sharded GGUF keeps mmproj and MTP pairing intact in single-model folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-shards-'))
  try {
    const s1 = path.join(dir, 'Qwen4-35B-00001-of-00003.gguf')
    const s2 = path.join(dir, 'Qwen4-35B-00002-of-00003.gguf')
    const s3 = path.join(dir, 'Qwen4-35B-00003-of-00003.gguf')
    const mmproj = path.join(dir, 'mmproj-Qwen4-f16.gguf')
    const mtp = path.join(dir, 'mtp-Qwen4-Q4_K_M.gguf')
    for (const f of [s1, s2, s3, mmproj, mtp]) fs.writeFileSync(f, 'x')

    assert.equal(isSiblingShardOf(s2, s1), true)
    assert.equal(isSiblingShardOf(mmproj, s1), false)
    assert.equal(findSiblingMmproj(s1), mmproj)
    assert.equal(findSiblingMtp(s1), mtp)
    assert.equal(looksLikeMtpName('model-draft-Q4_K_M.gguf'), true)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('readGgufTensorBreakdown classifies per_layer_token_embd / ngm / ple into cpuOnlyMB across shards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-ngm-'))
  try {
    const s1 = path.join(dir, 'TestModel-00001-of-00002.gguf')
    const s2 = path.join(dir, 'TestModel-00002-of-00002.gguf')
    const MB = 1048576
    writeTinyGguf(s1, [
      { name: 'blk.0.attn_q.weight', bytes: 2 * MB },
      { name: 'blk.0.ffn_gate_exps.weight', bytes: 4 * MB },
    ])
    writeTinyGguf(s2, [
      { name: 'per_layer_token_embd.weight', bytes: 3 * MB },
      { name: 'blk.0.ngm.weight', bytes: 2 * MB },
    ])
    const bd = readGgufTensorBreakdown(s1)
    assert.ok(bd, 'expected breakdown')
    assert.equal(bd.denseMB, 2)
    assert.equal(bd.expertMB, 4)
    assert.equal(bd.cpuOnlyMB, 5)
    assert.equal(bd.hasSpecialTables, true)
    assert.equal(bd.tensorCount, 4)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('planDenseOffload deducts cpuOnlyMB when table is not forced into VRAM', () => {
  // 20GB total file with 10GB CPU-only table -> only 10GB needs VRAM, fits in 15GB free
  const ramPlan = planDenseOffload({
    modelMB: 20480,
    cpuOnlyMB: 10240,
    blockCount: 40,
    freeMB: 15000,
    totalMB: 16384,
    contextWindow: 8192,
  })
  assert.equal(ramPlan.fit, true)
  assert.equal(ramPlan.gpuLayers, null)

  // If forced into VRAM (cpuOnlyMB=0), 20GB does not fit in 15GB free -> partial offload
  const vramPlan = planDenseOffload({
    modelMB: 20480,
    cpuOnlyMB: 0,
    blockCount: 40,
    freeMB: 15000,
    totalMB: 16384,
    contextWindow: 8192,
  })
  assert.equal(vramPlan.fit, false)
  assert.ok(vramPlan.gpuLayers !== null && vramPlan.gpuLayers < 40)
})

test('modality and backend guards prevent Strata/GGUF/Diffusion misrouting', () => {
  assert.ok(DIFFUSION_ARCH_RE.test('flux'))
  assert.ok(DIFFUSION_ARCH_RE.test('wan'))
  assert.equal(detectModelModality({ model: 'foo.gguf', ggufArch: 'flux' }), 'image')
  assert.equal(detectModelModality({ model: 'bar.gguf', ggufArch: 'wan' }), 'video')

  const nvHw = { gpus: [{ name: 'NVIDIA Tesla T10', vendor: 'nvidia', vramMB: 16384 }] }
  const strataPlan = selectOptimalBackend({
    modality: 'llm',
    modelPath: 'D:\\SuiXin\\Mods\\Strata\\Qwen4-35B\\model.gguf',
    hardware: nvHw,
    installed: { llamaBackends: ['llamacpp-cuda'], strataInstalled: true },
  })
  assert.equal(strataPlan.backend, 'strata-cuda')
})

test('special options are surfaced conditionally and config honors disableMtp/disableMmproj/tablePlacement', () => {
  const qwen4Opts = detectSpecialOptions({
    modality: 'llm',
    modelName: 'Qwen4-35B-A3B',
    breakdown: { cpuOnlyMB: 11500, expertMB: 15000, denseMB: 2000 },
    siblingMtp: 'D:\\Mods\\mtp-q4.gguf',
    siblingMmproj: 'D:\\Mods\\mmproj-f16.gguf',
  })
  assert.deepEqual(qwen4Opts.map((o) => o.key), ['tablePlacement', 'enableMtp', 'enableMmproj'])
  assert.equal(qwen4Opts[0].sizeMB, 11500)

  const plainOpts = detectSpecialOptions({
    modality: 'llm',
    modelName: 'Llama-3.2-3B-Q4_K_M',
    breakdown: { cpuOnlyMB: 0, expertMB: 0, denseMB: 2000 },
    siblingMtp: '',
    siblingMmproj: '',
  })
  assert.deepEqual(plainOpts, [])

  // Auto-tuning respects tablePlacement === 'vram' (does not subtract cpuOnlyMB)
  const vramDefaults = computeSmartDefaults({
    modality: 'llm',
    modelName: 'Qwen4-35B-A3B',
    modelSizeMB: 20000,
    breakdown: { cpuOnlyMB: 10000, expertMB: 8000, denseMB: 2000 },
    tablePlacement: 'vram',
    freeVramMB: 16000,
    totalVramMB: 16384,
  })
  assert.equal(vramDefaults.contextWindow, 4096)

  const { config: c } = normalizeConfig({
    slots: [{
      id: 'chat-llamacpp-cuda',
      backend: 'llamacpp-cuda',
      model: 'D:\\nonexistent\\Qwen4.gguf',
      disableMtp: true,
      disableMmproj: true,
      tablePlacement: 'disk',
    }],
  })
  assert.equal(c.slots[0].disableMtp, true)
  assert.equal(c.slots[0].disableMmproj, true)
  assert.equal(c.slots[0].tablePlacement, 'disk')
  assert.equal(c.slots[0].mtp, '')
  assert.equal(c.slots[0].mmproj, '')
})

test('UI add-slot modal wires omni/recommend and conditional special option controls', () => {
  const modals = read('ui-src/modals.js')
  const client = read('client.js')
  for (const needle of ['omni/recommend', 'dnp-add-table-placement', 'dnp-add-enable-mtp', 'dnp-add-enable-mmproj']) {
    assert.ok(modals.includes(needle), `modals.js missing ${needle}`)
    assert.ok(client.includes(needle), `client.js missing ${needle}`)
  }
})

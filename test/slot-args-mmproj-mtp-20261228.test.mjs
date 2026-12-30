import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  BASIC_PARAM_GROUPS,
  ADVANCED_PARAM_GROUPS,
  KNOWN_PRESET_KEYS,
  MTP_PRESET_KEYS,
  MTP_DRAFT_ONLY_KEYS,
  normalizePreset,
  presetToArgs,
  parseCliParams,
  filterPresetForSlot,
} from '../lib/slot-params.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { normalizeConfig, publicSlot } from '../lib/config.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

/** 生成一个最小合法 GGUF v3 文件，包含 architecture / context_length / block_count */
function writeMinimalGguf(filePath, { arch = 'qwen2', contextLength = 40960, blockCount = 36 } = {}) {
  const parts = []
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b }
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b }
  const str = (s) => { const sb = Buffer.from(s, 'utf8'); return Buffer.concat([u64(sb.length), sb]) }
  parts.push(Buffer.from('GGUF', 'ascii'))
  parts.push(u32(3)) // version
  parts.push(u64(0)) // tensorCount
  parts.push(u64(3)) // kvCount
  // 1) general.architecture (string = 8)
  parts.push(str('general.architecture'), u32(8), str(arch))
  // 2) <arch>.context_length (uint32 = 4)
  parts.push(str(`${arch}.context_length`), u32(4), u32(contextLength))
  // 3) <arch>.block_count (uint32 = 4)
  parts.push(str(`${arch}.block_count`), u32(4), u32(blockCount))
  fs.writeFileSync(filePath, Buffer.concat(parts))
}

test('slot-params exposes new context/RoPE/KV and mmproj/MTP keys, validates bounds, and translates CLI flags', () => {
  for (const k of [
    'kv-unified',
    'swa-full',
    'rope-scaling',
    'rope-freq-base',
    'rope-freq-scale',
    'yarn-ext-factor',
    'yarn-attn-factor',
    'no-mmproj-offload',
    'spec-type',
    'spec-draft-n-max',
    'spec-draft-n-min',
    'spec-draft-p-min',
    'spec-draft-sampling',
    'n-gpu-layers-draft',
    'ctx-size-draft',
    'cache-type-k-draft',
    'cache-type-v-draft',
  ]) {
    assert.ok(KNOWN_PRESET_KEYS.includes(k), `missing preset key: ${k}`)
  }
  const basic = BASIC_PARAM_GROUPS.flatMap((g) => g.items.map((i) => i.key))
  const adv = ADVANCED_PARAM_GROUPS.flatMap((g) => g.items.map((i) => i.key))
  assert.deepEqual(basic.filter((k) => adv.includes(k)), [], 'basic and advanced groups must not overlap')
  assert.ok(basic.length >= 12 && basic.length <= 20, `basic count expected 12..20, got ${basic.length}`)
  assert.ok(MTP_PRESET_KEYS.includes('spec-type'))
  assert.ok(MTP_DRAFT_ONLY_KEYS.includes('n-gpu-layers-draft'))

  const ok = normalizePreset({
    'kv-unified': 'true',
    'swa-full': 'false',
    'rope-scaling': 'yarn',
    'rope-freq-base': '1000000',
    'rope-freq-scale': '0.5',
    'yarn-ext-factor': '1',
    'yarn-attn-factor': '1.0',
    'no-mmproj-offload': 'true',
    'spec-type': 'draft-mtp',
    'spec-draft-n-max': '2',
    'spec-draft-n-min': '1',
    'spec-draft-p-min': '0.25',
    'spec-draft-sampling': 'greedy',
    'n-gpu-layers-draft': '0',
    'ctx-size-draft': '4096',
    'cache-type-k-draft': 'q8_0',
    'cache-type-v-draft': 'q8_0',
  })
  assert.deepEqual(ok.rejected, [])
  assert.equal(ok.preset['kv-unified'], 'true')
  assert.equal(ok.preset['rope-scaling'], 'yarn')
  assert.equal(ok.preset['n-gpu-layers-draft'], '0')
  assert.equal(ok.preset['ctx-size-draft'], '4096')
  assert.equal(ok.preset['no-mmproj-offload'], 'true')

  const bad = normalizePreset({
    'n-gpu-layers-draft': '999',
    'ctx-size-draft': '1.5',
    'cache-type-k-draft': 'invalid_q',
    'no-mmproj-offload': 'maybe',
    'rope-scaling': 'bogus',
    'kv-unified': 'yes',
  })
  assert.equal(bad.rejected.length, 6)

  const cli = presetToArgs({
    'kv-unified': 'true',
    'swa-full': 'false',
    'rope-scaling': 'yarn',
    'no-mmproj-offload': 'true',
    'spec-type': 'draft-mtp',
    'n-gpu-layers-draft': '0',
    'ctx-size-draft': '4096',
  })
  assert.ok(cli.includes('--kv-unified'))
  assert.ok(cli.includes('--no-swa-full'))
  assert.ok(cli.includes('--rope-scaling'))
  assert.ok(cli.includes('--no-mmproj-offload'))
  assert.ok(cli.includes('--n-gpu-layers-draft'))
  assert.ok(cli.includes('--ctx-size-draft'))

  assert.deepEqual(presetToArgs({ 'no-mmproj-offload': 'false', 'kv-unified': 'false', 'swa-full': 'true' }), [
    '--mmproj-offload', '--no-kv-unified', '--swa-full',
  ])

  const parsed = parseCliParams([
    '-ngld', '12', '-cd', '2048', '-ctkd', 'q8_0', '-ctvd', 'q4_0',
    '--no-mmproj-offload', '--kv-unified', '--no-swa-full', '--rope-scaling', 'linear',
  ])
  assert.equal(parsed['n-gpu-layers-draft'], '12')
  assert.equal(parsed['ctx-size-draft'], '2048')
  assert.equal(parsed['cache-type-k-draft'], 'q8_0')
  assert.equal(parsed['cache-type-v-draft'], 'q4_0')
  assert.equal(parsed['no-mmproj-offload'], 'true')
  assert.equal(parsed['kv-unified'], 'true')
  assert.equal(parsed['swa-full'], 'false')
  assert.equal(parsed['rope-scaling'], 'linear')
})

test('filterPresetForSlot and buildPresetIni skip orphan MTP/mmproj params when disabled', () => {
  const savedPreset = {
    'ctx-size': '16384',
    'n-gpu-layers': 'all',
    'kv-unified': 'true',
    'no-mmproj-offload': 'true',
    'spec-type': 'draft-mtp',
    'spec-draft-n-max': '2',
    'n-gpu-layers-draft': '0',
    'ctx-size-draft': '4096',
    'cache-type-k-draft': 'q8_0',
  }

  const enabledFiltered = filterPresetForSlot(savedPreset, {
    disableMtp: false,
    disableMmproj: false,
    mtp: 'D:\\models\\mtp-qwen.gguf',
    mmproj: 'D:\\models\\mmproj-qwen.gguf',
  })
  assert.equal(enabledFiltered['spec-type'], 'draft-mtp')
  assert.equal(enabledFiltered['spec-draft-n-max'], '2')
  assert.equal(enabledFiltered['n-gpu-layers-draft'], '0')
  assert.equal(enabledFiltered['no-mmproj-offload'], 'true')

  const disabledFiltered = filterPresetForSlot(savedPreset, {
    disableMtp: true,
    disableMmproj: true,
    mtp: '',
    mmproj: '',
  })
  assert.equal(disabledFiltered['ctx-size'], '16384')
  assert.equal(disabledFiltered['kv-unified'], 'true')
  assert.equal(disabledFiltered['spec-type'], undefined)
  assert.equal(disabledFiltered['spec-draft-n-max'], undefined)
  assert.equal(disabledFiltered['n-gpu-layers-draft'], undefined)
  assert.equal(disabledFiltered['ctx-size-draft'], undefined)
  assert.equal(disabledFiltered['cache-type-k-draft'], undefined)
  assert.equal(disabledFiltered['no-mmproj-offload'], undefined)

  const ngramFiltered = filterPresetForSlot({ 'spec-type': 'ngram-cache', 'spec-draft-n-max': '3' }, {
    disableMtp: true,
    mtp: '',
  })
  assert.equal(ngramFiltered['spec-type'], 'ngram-cache')
  assert.equal(ngramFiltered['spec-draft-n-max'], undefined)

  const iniEnabled = buildPresetIni([{
    id: 'qwen',
    backend: 'llamacpp-vulkan',
    model: 'D:\\models\\qwen.gguf',
    mmproj: 'D:\\models\\mmproj-qwen.gguf',
    mtp: 'D:\\models\\mtp-qwen.gguf',
    disableMmproj: false,
    disableMtp: false,
    preset: savedPreset,
  }])
  assert.match(iniEnabled.text, /mmproj = /)
  assert.match(iniEnabled.text, /model-draft = /)
  assert.match(iniEnabled.text, /spec-type = draft-mtp/)
  assert.match(iniEnabled.text, /n-gpu-layers-draft = 0/)
  assert.match(iniEnabled.text, /no-mmproj-offload = true/)
  assert.match(iniEnabled.text, /kv-unified = true/)

  const iniDisabled = buildPresetIni([{
    id: 'qwen',
    backend: 'llamacpp-vulkan',
    model: 'D:\\models\\qwen.gguf',
    mmproj: '',
    mtp: '',
    disableMmproj: true,
    disableMtp: true,
    preset: savedPreset,
  }])
  assert.doesNotMatch(iniDisabled.text, /mmproj = /)
  assert.doesNotMatch(iniDisabled.text, /model-draft = /)
  assert.doesNotMatch(iniDisabled.text, /spec-type = /)
  assert.doesNotMatch(iniDisabled.text, /spec-draft-n-max = /)
  assert.doesNotMatch(iniDisabled.text, /n-gpu-layers-draft = /)
  assert.doesNotMatch(iniDisabled.text, /no-mmproj-offload = /)
  assert.match(iniDisabled.text, /kv-unified = true/)
})

test('publicSlot exposes real GGUF modelLimits and detects availableMmproj/availableMtp conditionally', () => {
  const dirWithModules = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-with-mods-'))
  const dirPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-plain-'))
  try {
    const modelPath = path.join(dirWithModules, 'Qwen4-Q4_K_M.gguf')
    const mmprojPath = path.join(dirWithModules, 'mmproj-Qwen4-F16.gguf')
    const mtpPath = path.join(dirWithModules, 'mtp-Qwen4-Q8_0.gguf')
    writeMinimalGguf(modelPath, { arch: 'qwen3', contextLength: 40960, blockCount: 36 })
    fs.writeFileSync(mmprojPath, 'GGUF')
    fs.writeFileSync(mtpPath, 'GGUF')

    // Even when disabled, availableMmproj / availableMtp remain populated so UI still offers re-enable toggle
    const disabledCfg = normalizeConfig({
      backend: 'llamacpp-vulkan',
      slots: [{
        id: 'qwen4',
        backend: 'llamacpp-vulkan',
        model: modelPath,
        disableMmproj: true,
        disableMtp: true,
      }],
    }).config
    const pubDisabled = publicSlot(disabledCfg.slots[0])
    assert.equal(pubDisabled.mmproj, '')
    assert.equal(pubDisabled.mtp, '')
    assert.equal(pubDisabled.availableMmproj, mmprojPath)
    assert.equal(pubDisabled.availableMtp, mtpPath)
    assert.equal(pubDisabled.modelLimits.contextLength, 40960)
    assert.equal(pubDisabled.modelLimits.blockCount, 36)
    assert.equal(pubDisabled.modelLimits.architecture, 'qwen3')

    // Re-enabling re-discovers sibling files
    const reenabledCfg = normalizeConfig({
      backend: 'llamacpp-vulkan',
      slots: [{
        id: 'qwen4',
        backend: 'llamacpp-vulkan',
        model: modelPath,
        disableMmproj: false,
        disableMtp: false,
      }],
    }).config
    const pubEnabled = publicSlot(reenabledCfg.slots[0])
    assert.equal(pubEnabled.mmproj, mmprojPath)
    assert.equal(pubEnabled.mtp, mtpPath)

    // Plain model without mmproj/MTP files reports empty availableMmproj & availableMtp
    const plainModelPath = path.join(dirPlain, 'Plain-8B-Q4_K_M.gguf')
    writeMinimalGguf(plainModelPath, { arch: 'llama', contextLength: 8192, blockCount: 32 })
    const plainCfg = normalizeConfig({
      backend: 'llamacpp-vulkan',
      slots: [{
        id: 'plain',
        backend: 'llamacpp-vulkan',
        model: plainModelPath,
      }],
    }).config
    const pubPlain = publicSlot(plainCfg.slots[0])
    assert.equal(pubPlain.availableMmproj, '')
    assert.equal(pubPlain.availableMtp, '')
    assert.equal(pubPlain.modelLimits.contextLength, 8192)
    assert.equal(pubPlain.modelLimits.blockCount, 32)
  } finally {
    fs.rmSync(dirWithModules, { recursive: true, force: true })
    fs.rmSync(dirPlain, { recursive: true, force: true })
  }
})

test('index.js setSlotArgs and built client.js wire model-bounded context presets and conditional mmproj/MTP UI', () => {
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const setSlotIdx = indexSrc.indexOf('setSlotArgs: async (body) =>')
  assert.ok(setSlotIdx > 0)
  const setSlotChunk = indexSrc.slice(setSlotIdx, setSlotIdx + 7000)
  assert.ok(setSlotChunk.includes("Object.hasOwn(body, 'disableMmproj')"))
  assert.ok(setSlotChunk.includes("Object.hasOwn(body, 'disableMtp')"))

  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  for (const token of [
    'dnp-args-modules-group',
    'dnp-args-enable-mmproj',
    'dnp-args-enable-mtp',
    'dnp-args-mtp-entry',
    'dnp-args-mtp-toggle',
    'dnp-args-mtp-panel',
    'if (!hasMmprojModule && !hasMtpModule) return null',
    'availableMmproj',
    'availableMtp',
    'modelLimits',
    'dnp-ctx-presets',
    'dnp-ctx-preset-max',
    'dnp-ctx-scale-max',
    'dnp-param-ctx-size',
    'kv-unified',
    'swa-full',
    'rope-scaling',
    'rope-freq-base',
    'rope-freq-scale',
    'yarn-ext-factor',
    'yarn-attn-factor',
    'n-gpu-layers-draft',
    'ctx-size-draft',
    'cache-type-k-draft',
    'cache-type-v-draft',
    'no-mmproj-offload',
    'STRATA_MTP_PARAM_ITEMS',
    'FLM_PARAM_GROUPS',
    'OGA_PARAM_GROUPS',
    'kv-quant',
    'adapt-overlap',
    'vram-budget-gib',
    'ram-budget-gib',
    'expert-vram',
    'cpu-coexec',
    'draft-tokens',
    'draft-vocab',
  ]) {
    assert.ok(clientSrc.includes(token), `built client.js missing token: ${token}`)
  }
})

test('Strata preset validation, strataSlotLaunchArgs, and Strata/OGA modelLimits & module detection', async () => {
  const { STRATA_EXTRA_PRESET_KEYS } = await import('../lib/slot-params.mjs')
  const { strataSlotLaunchArgs } = await import('../lib/strata-service.mjs')

  const ok = normalizePreset({
    'ctx-size': '32768',
    parallel: '2',
    thinking: 'on',
    effort: 'high',
    'kv-quant': 'int8',
    'adapt-overlap': '1',
    'vram-budget-gib': '14.5',
    'ram-budget-gib': '48',
    'expert-vram': '16',
    'cpu-coexec': '4',
    ple: 'q4',
    'draft-tokens': '3',
    'draft-vocab': '32768',
  }, STRATA_EXTRA_PRESET_KEYS)
  assert.deepEqual(ok.rejected, [])
  assert.equal(ok.preset.effort, 'high')
  assert.equal(ok.preset['kv-quant'], 'int8')
  assert.equal(ok.preset['cpu-coexec'], '4')
  assert.equal(ok.preset['draft-tokens'], '3')

  const bad = normalizePreset({
    effort: 'ultra',
    'kv-quant': 'q2_k',
    'cpu-coexec': 'auto',
    'draft-tokens': '99',
    ple: 'q2',
  }, STRATA_EXTRA_PRESET_KEYS)
  assert.equal(bad.rejected.length, 5)

  const enabledArgs = strataSlotLaunchArgs({
    disableMtp: false,
    preset: ok.preset,
  })
  assert.ok(enabledArgs.includes('--effort') && enabledArgs.includes('high'))
  assert.ok(enabledArgs.includes('--cpu-coexec') && enabledArgs.includes('4'))
  assert.ok(enabledArgs.includes('--vram-budget-gib') && enabledArgs.includes('14.5'))
  assert.ok(enabledArgs.includes('--ple') && enabledArgs.includes('q4'))
  assert.ok(enabledArgs.includes('--draft-tokens') && enabledArgs.includes('3'))
  assert.ok(enabledArgs.includes('--draft-vocab') && enabledArgs.includes('32768'))

  const disabledMtpArgs = strataSlotLaunchArgs({
    disableMtp: true,
    preset: ok.preset,
  })
  const dtIdx = disabledMtpArgs.indexOf('--draft-tokens')
  assert.ok(dtIdx >= 0 && disabledMtpArgs[dtIdx + 1] === '0')
  assert.ok(!disabledMtpArgs.includes('--draft-vocab'))

  // Strata Vision.strata & mtp.strata detection + config.json context length + OGA genai_config.json context length
  const strataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-strata-mod-'))
  const ogaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-oga-mod-'))
  try {
    const strataModel = path.join(strataDir, 'Qwen4-35B.strata')
    const strataVision = path.join(strataDir, 'Vision.strata')
    const strataMtp = path.join(strataDir, 'Qwen4-MTP.strata')
    fs.writeFileSync(strataModel, 'STRATA')
    fs.writeFileSync(strataVision, 'STRATA')
    fs.writeFileSync(strataMtp, 'STRATA')
    fs.writeFileSync(path.join(strataDir, 'config.json'), JSON.stringify({ max_position_embeddings: 262144 }))

    const pubStrata = publicSlot({
      id: 'chat-strata-cuda',
      backend: 'strata-cuda',
      model: strataModel,
      disableMmproj: true,
      disableMtp: false,
    })
    assert.equal(pubStrata.availableMmproj, strataVision)
    assert.equal(pubStrata.availableMtp, strataMtp)
    assert.equal(pubStrata.modelLimits.contextLength, 262144)

    fs.writeFileSync(path.join(ogaDir, 'genai_config.json'), JSON.stringify({
      model: {
        context_length: 16384,
        decoder: {
          session_options: {
            provider_options: [{ RyzenAI: { hybrid_opt_max_seq_length: 8192 } }],
          },
        },
      },
    }))
    const pubOga = publicSlot({
      id: 'oga',
      backend: 'amd-hybrid',
      model: ogaDir,
    })
    assert.equal(pubOga.modelLimits.contextLength, 8192)
    assert.equal(pubOga.availableMmproj, '')
    assert.equal(pubOga.availableMtp, '')
  } finally {
    fs.rmSync(strataDir, { recursive: true, force: true })
    fs.rmSync(ogaDir, { recursive: true, force: true })
  }
})

test('Strata binary zstd tail manifest extracts 1M contextLength without config.json (synthetic + real Qwen4)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-strata-zstd-'))
  try {
    const manifestJson = JSON.stringify({
      format: 'strata_v1.2',
      model_name: 'Qwen4-35B-A3B-Ultra',
      config: {
        model_type: 'qwen4_moe',
        text_config: {
          max_position_embeddings: 1048576,
          num_hidden_layers: 40,
        },
      },
    })
    const compressed = zlib.zstdCompressSync(Buffer.from(manifestJson, 'utf8'))
    const header = Buffer.alloc(64)
    header.write('STRATA', 0, 'ascii')
    header.writeBigUInt64LE(64n, 32)
    header.writeBigUInt64LE(BigInt(compressed.length), 40)

    const modelPath = path.join(dir, 'Qwen4-35B-A3B-Ultra.strata')
    const visionPath = path.join(dir, 'Qwen4-35B-A3B-Vision.strata')
    const mtpPath = path.join(dir, 'Qwen4-35B-A3B-MTP.strata')
    fs.writeFileSync(modelPath, Buffer.concat([header, compressed]))
    fs.writeFileSync(visionPath, 'STRATA')
    fs.writeFileSync(mtpPath, 'STRATA')

    // By file path
    const pubFile = publicSlot({
      id: 'qwen4-file',
      backend: 'strata-cuda',
      model: modelPath,
    })
    assert.equal(pubFile.modelLimits.contextLength, 1048576)
    assert.equal(pubFile.modelLimits.blockCount, 40)
    assert.equal(pubFile.modelLimits.architecture, 'qwen4_moe')
    assert.equal(pubFile.availableMmproj, visionPath)
    assert.equal(pubFile.availableMtp, mtpPath)

    // By directory path
    const pubDir = publicSlot({
      id: 'qwen4-dir',
      backend: 'strata-cuda',
      model: dir,
    })
    assert.equal(pubDir.modelLimits.contextLength, 1048576)
    assert.equal(pubDir.modelLimits.blockCount, 40)
    assert.equal(pubDir.modelLimits.architecture, 'qwen4_moe')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // Real Qwen4 Strata file verification if present on local disk
  const realQwen4 = 'D:\\DSHQK\\SuiXin\\Mods\\Strata\\models\\Qwen4-35B-A3B-Strata\\Qwen4-35B-A3B-Ultra.strata'
  if (fs.existsSync(realQwen4)) {
    const pubReal = publicSlot({
      id: 'qwen4-real',
      backend: 'strata-cuda',
      model: realQwen4,
    })
    assert.equal(pubReal.modelLimits.contextLength, 1048576)
    assert.equal(pubReal.modelLimits.blockCount, 40)
    assert.equal(pubReal.modelLimits.architecture, 'qwen4_moe')
    assert.match(pubReal.availableMmproj, /Vision\.strata$/i)
    assert.match(pubReal.availableMtp, /MTP\.strata$/i)
  }

  // Built client.js includes 256K / 512K / 1M options
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('1048576'), 'client.js should include 1048576 (1M) context option')
  assert.ok(clientSrc.includes('524288'), 'client.js should include 524288 (512K) context option')
  assert.ok(clientSrc.includes('262144'), 'client.js should include 262144 (256K) context option')
})

test('readGgufLimits skips huge >400KB tokenizer arrays without truncating trailing context_length', async () => {
  const { readGgufLimits } = await import('../lib/gguf-meta.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-gguf-bigarr-'))
  try {
    const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b }
    const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b }
    const str = (s) => { const sb = Buffer.from(s, 'utf8'); return Buffer.concat([u64(sb.length), sb]) }

    const bigCount = 50000
    const tokenItem = str('tok_abcd')
    const arrBuf = Buffer.concat(Array.from({ length: bigCount }, () => tokenItem)) // ~800KB (> 256KB)
    const parts = [
      Buffer.from('GGUF', 'ascii'),
      u32(3),
      u64(0), // tensorCount
      u64(4), // kvCount
      // 1) general.architecture
      str('general.architecture'), u32(8), str('qwen4'),
      // 2) huge tokenizer string array placed BEFORE context_length
      str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(bigCount), arrBuf,
      // 3) context_length placed well past 256KB
      str('qwen4.context_length'), u32(4), u32(1048576),
      // 4) block_count
      str('qwen4.block_count'), u32(4), u32(40),
    ]
    const fp = path.join(dir, 'BigVocab-Qwen4.gguf')
    fs.writeFileSync(fp, Buffer.concat(parts))

    const lim = readGgufLimits(fp)
    assert.equal(lim.architecture, 'qwen4')
    assert.equal(lim.contextLength, 1048576)
    assert.equal(lim.blockCount, 40)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readJsonContextLength handles extended config.json keys (context_length / text_config.max_sequence_length)', () => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-cfg1-'))
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-cfg2-'))
  try {
    fs.writeFileSync(path.join(dir1, 'config.json'), JSON.stringify({
      text_config: { max_sequence_length: 524288 },
    }))
    const p1 = publicSlot({ id: 'hf1', backend: 'llamacpp-vulkan', model: dir1 })
    assert.equal(p1.modelLimits.contextLength, 524288)

    fs.writeFileSync(path.join(dir2, 'config.json'), JSON.stringify({
      context_length: 1048576,
    }))
    const p2 = publicSlot({ id: 'hf2', backend: 'llamacpp-vulkan', model: dir2 })
    assert.equal(p2.modelLimits.contextLength, 1048576)
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true })
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

test('auto-tune scripts carry ctx/KV/MTP-aware optimizations and slot.preset sync', () => {
  const ggufTune = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune.mjs'), 'utf8')
  assert.ok(ggufTune.includes('--tune-kv'))
  assert.ok(ggufTune.includes('--ctx'))
  assert.ok(ggufTune.includes('opts.useMtp = !slot.disableMtp'))
  assert.ok(ggufTune.includes("preset['kv-unified'] === 'true'"))
  assert.ok(ggufTune.includes("nextPreset['spec-type'] = 'draft-mtp'"))

  const strataTune = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune-strata.mjs'), 'utf8')
  assert.ok(strataTune.includes('--ctx'))
  assert.ok(strataTune.includes('--include-spec0'))
  assert.ok(strataTune.includes('publicSlot(slot)'))
  assert.ok(strataTune.includes("'kv-quant': String(winner.params.kv)"))
  assert.ok(strataTune.includes("'adapt-overlap': String(winner.params.overlap)"))
  assert.ok(strataTune.includes("'draft-tokens': String(winner.params.spec)"))
})

test('applyStrataServeOverrides preserves kv-quant, draft-tokens, and adapt-overlap on cold launch configs', async () => {
  const { applyStrataServeOverrides } = await import('../lib/strata-service.mjs')
  const base = {
    args: ['--pack', 'p', '--kv', 'int8', '--spec', '2'],
    args_written: ['--pack', 'p', '--kv', 'int8', '--spec', '2'],
    args_derived: ['--pack', 'p', '--kv', 'int8', '--spec', '2'],
    env: { FOO: '1' },
  }
  const slot = {
    disableMtp: false,
    preset: { 'kv-quant': 'k8v4', 'draft-tokens': '3', 'adapt-overlap': '1' },
  }
  const { config: out, changed } = applyStrataServeOverrides(base, slot)
  assert.equal(changed, true)
  assert.deepEqual(out.args, ['--pack', 'p', '--kv', 'k8v4', '--spec', '3'])
  assert.deepEqual(out.args_written, out.args)
  assert.deepEqual(out.args_derived, out.args)
  assert.equal(out.qwen4_mtp_spec, 3)
  assert.equal(out.env.FOO, '1')
  assert.equal(out.env.STRATA_ADAPT_OVERLAP, '1')
})

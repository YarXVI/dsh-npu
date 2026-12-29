import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveTtsDevice, scanTtsModels } from '../lib/tts-service.mjs'
import { normalizeConfig, publicConfig, TTS_DEFAULTS } from '../lib/config.mjs'

test('resolveTtsDevice：双卡环境自动避开 Strata 主卡，分流到副卡（DirectML）', () => {
  const gpus = [
    { index: 0, name: 'AMD Radeon GPU', vendor: 'amd', vramMB: 16304 },
    { index: 1, name: 'NVIDIA Tesla GPU', vendor: 'nvidia', vramMB: 16384 },
  ]
  const r = resolveTtsDevice(
    { provider: 'auto', deviceId: '' },
    gpus,
    { backendPref: 'strata-cuda', deviceBinding: { strata: '1' } },
  )
  assert.equal(r.provider, 'dml')
  assert.equal(r.deviceId, 0)
  assert.match(r.label, /GPU0/)
  assert.match(r.reason, /副卡/)
})

test('resolveTtsDevice：单卡开启省显存策略时退回 CPU，关闭时走 DirectML', () => {
  const single = [{ index: 0, name: 'Single GPU', vendor: 'nvidia', vramMB: 16384 }]
  const rCpu = resolveTtsDevice(
    { provider: 'auto', deviceId: '' },
    single,
    { dualEngine: { enabled: true, utilityCpuOnly: true } },
  )
  assert.equal(rCpu.provider, 'cpu')
  assert.equal(rCpu.deviceId, null)

  const rDml = resolveTtsDevice(
    { provider: 'auto', deviceId: '' },
    single,
    { dualEngine: { enabled: true, utilityCpuOnly: false } },
  )
  assert.equal(rDml.provider, 'dml')
  assert.equal(rDml.deviceId, 0)
})

test('resolveTtsDevice：支持手动指定 GPU 或 CPU', () => {
  const gpus = [
    { index: 0, name: 'GPU Zero', vendor: 'amd' },
    { index: 1, name: 'GPU One', vendor: 'nvidia' },
  ]
  assert.equal(resolveTtsDevice({ provider: 'auto', deviceId: 'cpu' }, gpus).provider, 'cpu')
  const rCuda = resolveTtsDevice({ provider: 'cuda', deviceId: '1' }, gpus)
  assert.equal(rCuda.provider, 'cuda')
  assert.equal(rCuda.deviceId, 1)
})

test('scanTtsModels：识别 Mods/TTS 下的 ONNX 语音克隆模型包', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tts-test-'))
  try {
    const dir = path.join(tmp, 'Mods', 'TTS', 'CosyVoice2-0.5B-ONNX')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'flow.onnx'), 'dummy')
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      name: 'CosyVoice2 0.5B',
      family: 'cosyvoice2',
      cloneSupported: true,
      languages: ['zh', 'en', 'ja'],
    }))
    const list = scanTtsModels(tmp)
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'CosyVoice2-0.5B-ONNX')
    assert.equal(list[0].name, 'CosyVoice2 0.5B')
    assert.equal(list[0].cloneSupported, true)
    assert.deepEqual(list[0].onnxFiles, ['flow.onnx'])
    assert.equal(list[0].backend, 'onnx-tts')
    assert.ok(list[0].size > 0)

    const nestedDir = path.join(tmp, 'Mods', 'GGUF', 'TTS', 'Nested-TTS')
    fs.mkdirSync(path.join(nestedDir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(nestedDir, 'sub', 'model.onnx'), '12345')
    const list2 = scanTtsModels(tmp)
    assert.equal(list2.length, 2)
    assert.ok(list2.some((m) => m.id === 'Nested-TTS' && m.onnxFiles.includes('sub/model.onnx')))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('config：normalizeConfig 与 publicConfig 正确透传 tts 字段', () => {
  const { config: defCfg } = normalizeConfig({})
  assert.deepEqual(defCfg.tts, TTS_DEFAULTS)

  const { config } = normalizeConfig({
    tts: { enabled: true, provider: 'dml', deviceId: '0', model: 'CosyVoice2', idleSec: 120, sampleRate: 24000, speed: 1.25 },
  })
  assert.equal(config.tts.enabled, true)
  assert.equal(config.tts.provider, 'dml')
  assert.equal(config.tts.deviceId, '0')
  assert.equal(config.tts.idleSec, 120)
  assert.equal(config.tts.speed, 1.25)

  const pub = publicConfig(config)
  assert.deepEqual(pub.tts, config.tts)
})

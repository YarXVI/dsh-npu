import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseTree, parseModelScopeTree, isStrataTokenizerPath, isOnnxCompanionPath } from '../lib/model-hub.mjs'
import { safeModelDestByFormat, BackendService } from '../lib/backend-service.mjs'
import { serveConfigMatches } from '../lib/strata.mjs'

test('isStrataTokenizerPath recognizes tokenizer/ subfolder and root tokenizer files', () => {
  assert.equal(isStrataTokenizerPath('tokenizer/tokenizer.json'), true)
  assert.equal(isStrataTokenizerPath('tokenizer/tokenizer_config.json'), true)
  assert.equal(isStrataTokenizerPath('tokenizer/chat_template.jinja'), true)
  assert.equal(isStrataTokenizerPath('tokenizer/generation_config.json'), true)
  assert.equal(isStrataTokenizerPath('tokenizer.json'), true)
  assert.equal(isStrataTokenizerPath('README.md'), false)
  assert.equal(isStrataTokenizerPath('Qwen4-35B-A3B-Ultra.strata'), false)
})

test('parseTree retains Strata tokenizer, Loop/DFlash safetensors sidecars, and Engram table', () => {
  const entries = [
    { type: 'file', path: 'Qwen4-35B-A3B-Ultra.strata', size: 28_000_000_000 },
    { type: 'file', path: 'Qwen4-35B-A3B-PLE-Q4.gguf', size: 11_500_000_000 },
    { type: 'file', path: 'Qwen4-35B-A3B-MTP.strata', size: 375_000_000 },
    { type: 'file', path: 'Qwen4-35B-A3B-Loop.safetensors', size: 420_000_000 },
    { type: 'file', path: 'tokenizer/tokenizer.json', size: 13_305_274 },
    { type: 'file', path: 'tokenizer/tokenizer_config.json', size: 8_645 },
    { type: 'file', path: 'tokenizer/chat_template.jinja', size: 11_897 },
    { type: 'file', path: 'tokenizer/generation_config.json', size: 201 },
    { type: 'file', path: 'README.md', size: 2048 },
  ]
  const files = parseTree(entries)
  const tok = files.find((f) => f.role === 'tokenizer')
  assert.ok(tok)
  assert.equal(tok.paths.length, 4)
  const loop = files.find((f) => f.path === 'Qwen4-35B-A3B-Loop.safetensors')
  assert.ok(loop)
  assert.equal(loop.role, 'mtp')
  assert.equal(loop.roleLabel, 'Loop 适配器')

  const main = files.find((f) => f.role === 'main')
  assert.equal(main.recommendedMtp, 'Qwen4-35B-A3B-MTP.strata')
  assert.deepEqual(main.tokenizerPaths, tok.paths)

  // Hy4 Engram .strata should be classified as ple (not main)
  const hy4 = parseTree([
    { type: 'file', path: 'Hy4-Flash-SQ-64.strata', size: 62_000_000_000 },
    { type: 'file', path: 'Hy4-Flash-Engram-Q8.strata', size: 67_000_000_000 },
  ])
  const engram = hy4.find((f) => f.path === 'Hy4-Flash-Engram-Q8.strata')
  assert.ok(engram)
  assert.equal(engram.role, 'ple')
  assert.equal(engram.ple, true)

  const msJson = { Success: true, Data: { Files: entries.map((e) => ({ Type: 'blob', Path: e.path, Size: e.size })) } }
  assert.equal(parseModelScopeTree(msJson).find((f) => f.role === 'tokenizer').paths.length, 4)
})

test('parseTree merges ONNX external data (.onnx_data / .onnx.data) and preserves companion configs', () => {
  assert.equal(isOnnxCompanionPath('genai_config.json'), true)
  assert.equal(isOnnxCompanionPath('tokens.txt'), true)
  assert.equal(isOnnxCompanionPath('voices-v1.0.bin'), true)

  const onnxFiles = parseTree([
    { type: 'file', path: 'model.onnx', size: 4_000_000 },
    { type: 'file', path: 'model.onnx.data', size: 3_500_000_000 },
    { type: 'file', path: 'genai_config.json', size: 4096 },
    { type: 'file', path: 'tokenizer.json', size: 10_000_000 },
    { type: 'file', path: 'tokens.txt', size: 5120 },
  ])
  const main = onnxFiles.find((f) => f.role === 'main')
  assert.ok(main)
  assert.deepEqual(main.paths, ['model.onnx', 'model.onnx.data'])
  assert.equal(main.size, 3_504_000_000)
  const comp = onnxFiles.find((f) => f.role === 'tokenizer')
  assert.ok(comp)
  assert.equal(comp.format, 'ONNX')
  assert.equal(comp.paths.length, 3)
  assert.deepEqual(main.tokenizerPaths, comp.paths)
})

test('safeModelDestByFormat allows Strata/ONNX companion files and serveConfigMatches rejects dead paths', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-tok-'))
  try {
    const modsRoot = path.join(tmpRoot, 'Mods')
    const tokDest = safeModelDestByFormat(modsRoot, 'tokenizer/tokenizer.json', {
      subdir: 'Qwen4-35B-A3B-Strata',
      forceFormat: 'Strata',
    })
    assert.equal(
      path.normalize(tokDest),
      path.normalize(path.join(modsRoot, 'Strata', 'models', 'Qwen4-35B-A3B-Strata', 'tokenizer', 'tokenizer.json')),
    )
    const loopDest = safeModelDestByFormat(modsRoot, 'Qwen4-35B-A3B-Loop.safetensors', {
      subdir: 'Qwen4-35B-A3B-Strata',
      forceFormat: 'Strata',
    })
    assert.ok(loopDest.endsWith('Qwen4-35B-A3B-Loop.safetensors'))

    const onnxDataDest = safeModelDestByFormat(modsRoot, 'model.onnx.data', {
      subdir: 'Phi-4-ONNX',
      forceFormat: 'ONNX',
    })
    assert.ok(onnxDataDest.endsWith(path.join('ONNX', 'Phi-4-ONNX', 'model.onnx.data')))
    const onnxCfgDest = safeModelDestByFormat(modsRoot, 'genai_config.json', {
      subdir: 'Phi-4-ONNX',
      forceFormat: 'ONNX',
    })
    assert.ok(onnxCfgDest.endsWith(path.join('ONNX', 'Phi-4-ONNX', 'genai_config.json')))

    fs.mkdirSync(path.dirname(tokDest), { recursive: true })
    fs.writeFileSync(tokDest, '{}')
    fs.writeFileSync(path.join(path.dirname(tokDest), 'chat_template.jinja'), '{{ prompt }}')

    const svc = new BackendService({ root: tmpRoot })
    const annotated = svc.annotateRepoFiles('strata-engine/Qwen4-35B-A3B-Strata', [
      {
        path: 'tokenizer/chat_template.jinja',
        paths: ['tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json'],
        role: 'tokenizer',
        tokenizer: true,
        format: 'Strata',
        size: 100,
      },
    ])
    assert.equal(annotated[0].installed, true)

    // serveConfigMatches rejects a config pointing to a non-existent model/pack path
    const missingModel = path.join(tmpRoot, 'nonexistent.gguf')
    assert.equal(serveConfigMatches({ args: ['--model', missingModel] }, { modelPath: missingModel }), false)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

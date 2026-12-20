/**
 * 1.9.85：下载按格式分流（GGUF → GGUF/，ONNX → ONNX/，Strata → Strata/）。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BackendService, safeModelDestByFormat } from '../lib/backend-service.mjs'
import { formatOfModelFile, scanMods, looksLikeMtpName } from '../lib/mods.mjs'
import { parseTree } from '../lib/model-hub.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-fmt-'))

test('1.9.85：按扩展名认格式，未知后缀返回空（不乱放）', () => {
  assert.equal(formatOfModelFile('x.gguf'), 'GGUF')
  assert.equal(formatOfModelFile('X.GGUF'), 'GGUF')
  assert.equal(formatOfModelFile('model.onnx'), 'ONNX')
  assert.equal(formatOfModelFile('model.ort'), 'ONNX')
  assert.equal(formatOfModelFile('x.strata'), 'Strata')
  assert.equal(formatOfModelFile('x.flm'), 'FLM')
  for (const bad of ['x.exe', 'x.bin', 'x.safetensors', '', null]) {
    assert.equal(formatOfModelFile(bad), '', '不该认：' + bad)
  }
})

test('1.9.85：目标目录按格式分流；未知后缀/穿越/绝对路径拒绝', () => {
  const mods = path.join('D:', 'data', 'Mods')
  assert.equal(safeModelDestByFormat(mods, 'a.gguf'), path.resolve(mods, 'GGUF', 'a.gguf'))
  assert.equal(safeModelDestByFormat(mods, 'm.onnx'), path.resolve(mods, 'ONNX', 'm.onnx'))
  assert.equal(safeModelDestByFormat(mods, 'm.ort'), path.resolve(mods, 'ONNX', 'm.ort'))
  assert.equal(safeModelDestByFormat(mods, 'm.strata'), path.resolve(mods, 'Strata', 'm.strata'))
  // ONNX 模型包：repo 作为子目录（多文件同包）
  assert.equal(
    safeModelDestByFormat(mods, 'onnx/model.onnx', { subdir: 'Qwen/Qwen2.5-ONNX' }),
    path.resolve(mods, 'ONNX', 'Qwen__Qwen2.5-ONNX', 'onnx', 'model.onnx'),
  )
  assert.throws(() => safeModelDestByFormat(mods, 'evil.exe'), /只支持/)
  assert.throws(() => safeModelDestByFormat(mods, '..\\evil.onnx'), /不能包含 \.\./)
  assert.throws(() => safeModelDestByFormat(mods, 'C:\\Windows\\x.onnx'), /相对文件名/)
})

test('1.9.85：downloadModel 下 ONNX 落到 Mods/ONNX，不再丢进 GGUF', async () => {
  const root = tmp()
  const body = Buffer.from('ONNX-fake')
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length })
    res.end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = 'http://127.0.0.1:' + server.address().port + '/model.onnx'
  try {
    const svc = new BackendService({ root, allowLoopbackForTest: true })
    const r = await svc.downloadModel({ url, file: 'model.onnx', subdir: 'org/repo' })
    assert.equal(r.ok, true)
    assert.equal(path.resolve(r.file), path.resolve(root, 'Mods', 'ONNX', 'org__repo', 'model.onnx'))
    assert.ok(fs.existsSync(r.file))
    // GGUF 目录不能被污染
    const ggufDir = path.join(root, 'Mods', 'GGUF')
    assert.deepEqual(fs.existsSync(ggufDir) ? fs.readdirSync(ggufDir) : [], [])
  } finally {
    await new Promise((r) => server.close(r))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('1.9.85：文件树可按格式过滤（默认只列 GGUF，要求时列 ONNX）', () => {
  const tree = [
    { type: 'file', path: 'a.gguf', size: 1 },
    { type: 'file', path: 'onnx/model.onnx', size: 2 },
    { type: 'file', path: 'onnx/model.onnx_data', size: 3 },
    { type: 'file', path: 'genai_config.json', size: 4 },
  ]
  assert.deepEqual(parseTree(tree).map((f) => f.path), ['a.gguf'])
  const both = parseTree(tree, { formats: ['gguf', 'onnx'] })
  assert.deepEqual(both.map((f) => f.path), ['a.gguf', 'onnx/model.onnx'])
  assert.equal(both[1].format, 'ONNX')
  assert.equal(both[0].format, 'GGUF')
})

test('1.9.86：files 批量下载 —— 分片一次下全，全部落在同一模型文件夹', async () => {
  const root = tmp()
  const payload = Buffer.from('GGUF-shard')
  const fetchImpl = async (url) => ({
    ok: true, url: String(url),
    headers: { get: () => String(payload.length) },
    body: { getReader() { let done = false; return { async read() { if (done) return { done: true }; done = true; return { done: false, value: payload } } } } },
  })
  try {
    const svc = new BackendService({ root, fetch: fetchImpl })
    const r = await svc.downloadModel({ repo: 'org/repo', files: ['m-00001-of-00002.gguf', 'm-00002-of-00002.gguf'] })
    assert.equal(r.ok, true)
    assert.equal(r.files.length, 2)
    // 1.9.91：按 repo 末段建模型文件夹（repo='org/repo' → GGUF/repo/）
    const dir = path.join(root, 'Mods', 'GGUF', 'repo')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['m-00001-of-00002.gguf', 'm-00002-of-00002.gguf'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.88：批量下载的进度快照保留 repo/files/index（面板进度条的数据源）', async () => {
  const root = tmp()
  const payload = Buffer.from('GGUF-shard')
  const fetchImpl = async (url) => ({
    ok: true, url: String(url),
    headers: { get: () => String(payload.length) },
    body: { getReader() { let done = false; return { async read() { if (done) return { done: true }; done = true; return { done: false, value: payload } } } } },
  })
  try {
    const svc = new BackendService({ root, fetch: fetchImpl })
    await svc.downloadModel({ repo: 'org/repo', files: ['a-00001-of-00002.gguf', 'a-00002-of-00002.gguf'] })
    assert.equal(svc.download.state, 'done')
    assert.equal(svc.download.repo, 'org/repo')
    assert.deepEqual(svc.download.files, ['a-00001-of-00002.gguf', 'a-00002-of-00002.gguf'])
    assert.equal(svc.download.index, 1, '最后停在第二片')
    assert.equal(typeof svc.download.speed, 'number', '速度字段要存在（面板显示 MB/s）')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.90：MTP 草稿模型识别（mtp- 前缀 / -mtp- 中缀），普通模型不误判', () => {
  assert.equal(looksLikeMtpName('mtp-Qwen4-35B-A3B-Q4_K_M.gguf'), true)
  assert.equal(looksLikeMtpName('Qwen4-35B-A3B-mtp-Q4.gguf'), true)
  assert.equal(looksLikeMtpName('Qwen4-35B-A3B-Q4_K_M.gguf'), false)
  assert.equal(looksLikeMtpName('mmproj-Qwen4-BF16.gguf'), false)
  assert.equal(looksLikeMtpName('m.gguf'), false)
})

test('1.9.90：目录里只有 mtp + mmproj 时不产模型（不能把草稿当主模型）', () => {
  const root = tmp()
  const dir = path.join(root, 'Mods', 'GGUF', 'Qwen4-test')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'mtp-Qwen4-Q4_K_M.gguf'), Buffer.alloc(1200))
  fs.writeFileSync(path.join(dir, 'mmproj-Qwen4-BF16.gguf'), Buffer.alloc(500))
  try {
    const list = scanMods(path.join(root, 'Mods'))
    assert.equal(list.length, 0, '只有草稿+投影时不该产出模型：' + JSON.stringify(list.map((m) => m.file)))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.90：目录里有主模型时，选主模型而不是 mtp', () => {
  const root = tmp()
  const dir = path.join(root, 'Mods', 'GGUF', 'Qwen4-test')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'mtp-Qwen4-Q4_K_M.gguf'), Buffer.alloc(1200))
  fs.writeFileSync(path.join(dir, 'Qwen4-Q4_K_M.gguf'), Buffer.alloc(3000))
  fs.writeFileSync(path.join(dir, 'mmproj-Qwen4-BF16.gguf'), Buffer.alloc(500))
  try {
    const list = scanMods(path.join(root, 'Mods'))
    assert.equal(list.length, 1)
    assert.equal(list[0].file, 'Qwen4-Q4_K_M.gguf', '主模型不能被 mtp 顶掉')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.90：下载列表里 mtp 标草稿并排到主模型之后', () => {
  const files = parseTree([
    { type: 'file', path: 'mmproj-m.gguf', size: 5 },
    { type: 'file', path: 'mtp-m-Q4.gguf', size: 10 },
    { type: 'file', path: 'm-Q4_K_M.gguf', size: 100 },
  ])
  assert.deepEqual(files.map((f) => f.path), ['m-Q4_K_M.gguf', 'mtp-m-Q4.gguf', 'mmproj-m.gguf'])
  assert.equal(files[1].mtp, true)
  assert.equal(files[2].mmproj, true)
})

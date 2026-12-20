/**
 * mods 目录：插件不预装模型，只扫描用户自己放进去的 GGUF。
 * 用临时目录造几个假文件，验证解析和挑选逻辑。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { scanMods, findModel, parseQuant, parseParams, parseFamily, ensureModsDir } from '../lib/mods.mjs'

function tmpdir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mods-'))
  return d
}

test('文件名解析：量化 / 参数量 / 家族', () => {
  assert.equal(parseQuant('Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'), 'Q4_K_M')
  assert.equal(parseQuant('llama-3.2-3b-instruct-q8_0.gguf'), 'Q8_0')
  assert.equal(parseQuant('phi-3-mini-4k-instruct-IQ4_XS.gguf'), 'IQ4_XS')
  assert.equal(parseQuant('model.gguf'), '')

  assert.equal(parseParams('Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'), '1.5B')
  assert.equal(parseParams('Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf'), '8B')
  assert.equal(parseParams('embedding-gemma-300m.gguf'), '')

  assert.equal(parseFamily('Qwen2.5-1.5B-Instruct-Q4_K_M.gguf'), 'qwen')
  assert.equal(parseFamily('gemma-3-1b-it-Q4_K_M.gguf'), 'gemma')
})

test('扫描 mods：只认 .gguf，跳过 mmproj，支持子目录', () => {
  const root = tmpdir()
  try {
    const mods = ensureModsDir(root)
    fs.writeFileSync(path.join(mods, 'a-Q4_K_M.gguf'), Buffer.alloc(2048))
    fs.writeFileSync(path.join(mods, 'readme.txt'), 'not a model')
    fs.writeFileSync(path.join(mods, 'mmproj-vision.gguf'), Buffer.alloc(64))  // 视觉投影，不是主模型
    fs.mkdirSync(path.join(mods, 'qwen'), { recursive: true })
    fs.writeFileSync(path.join(mods, 'qwen', 'b-Q8_0.gguf'), Buffer.alloc(4096))

    const list = scanMods(mods)
    assert.equal(list.length, 2, '应该只认出 2 个真模型，实际：' + list.map((m) => m.file).join(','))
    assert.deepEqual(list.map((m) => m.file), ['a-Q4_K_M.gguf', 'b-Q8_0.gguf'])
    const b = list.find((m) => m.file === 'b-Q8_0.gguf')
    assert.equal(b.quant, 'Q8_0')
    assert.ok(b.path.includes('qwen'), '子目录里的模型要能扫到')
    assert.ok(b.sizeMB >= 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('目录不存在时返回空数组，不抛错', () => {
  assert.deepEqual(scanMods('Z:\\definitely-not-here'), [])
})

test('按名字挑模型：文件名优先，其次模糊匹配', () => {
  const list = [
    { file: 'Qwen2.5-1.5B-Q4_K_M.gguf', name: 'Qwen2.5-1.5B-Q4_K_M' },
    { file: 'gemma-3-1b-Q8_0.gguf', name: 'gemma-3-1b-Q8_0' },
  ]
  assert.equal(findModel(list, 'Qwen2.5-1.5B-Q4_K_M.gguf').file, 'Qwen2.5-1.5B-Q4_K_M.gguf')
  assert.equal(findModel(list, 'Qwen2.5-1.5B-Q4_K_M').file, 'Qwen2.5-1.5B-Q4_K_M.gguf')
  assert.equal(findModel(list, 'gemma').file, 'gemma-3-1b-Q8_0.gguf')
  assert.equal(findModel(list, ''), null)
  assert.equal(findModel(list, 'nope'), null)
})

test('1.9.79 tidyModsDir：孤儿投影/空目录移进 trash，有效模型与非 gguf 目录不动', async () => {
  const { tidyModsDir } = await import('../lib/mods.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-tidy-'))
  const mods = path.join(root, 'Mods')
  const mk = (name, files) => {
    fs.mkdirSync(path.join(mods, name), { recursive: true })
    for (const f2 of files) fs.writeFileSync(path.join(mods, name, f2), 'x')
  }
  try {
    mk('good-model', ['good-Q4_K_M.gguf', 'mmproj-good.gguf'])
    mk('orphan-mmproj', ['only.mmproj-f16.gguf'])
    fs.mkdirSync(path.join(mods, 'empty-dir'), { recursive: true })
    mk('notes-only', ['README.md'])
    const r = tidyModsDir(mods, { dataRoot: root })
    assert.deepEqual(r.kept.sort(), ['good-model', 'notes-only'])
    assert.equal(r.moved.length, 2)
    assert.ok(r.moved.some((x) => x.name === 'orphan-mmproj' && /mmproj/.test(x.reason)))
    assert.ok(r.moved.some((x) => x.name === 'empty-dir'))
    assert.ok(!fs.existsSync(path.join(mods, 'orphan-mmproj')), '孤儿目录应被移走')
    assert.ok(fs.existsSync(path.join(mods, 'good-model', 'good-Q4_K_M.gguf')), '有效模型不能动')
    // 数据不删：应在 trash 里能找到
    const trashHits = []
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else trashHits.push(p) } }
    walk(path.join(root, 'trash'))
    assert.ok(trashHits.some((p) => p.includes('only.mmproj-f16.gguf')), '投影文件应被保留在 trash：' + trashHits.join(' | '))
    // dryRun 不动文件
    mk('orphan2', ['a.mmproj-f16.gguf'])
    const dry = tidyModsDir(mods, { dataRoot: root, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.ok(fs.existsSync(path.join(mods, 'orphan2')), 'dryRun 不能真的移动')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 1.9.79：模型目录按**格式**分类（用户要求：GGUF / Strata / 后续可能有的 ONNX）
 * ────────────────────────────────────────────────────────────────────────── */

test('1.9.79 scanMods 扫 Mods/GGUF 子目录，且不会把格式目录当成模型', async () => {
  const { scanMods, ensureModsDir } = await import('../lib/mods.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-fmt-'))
  try {
    const mods = ensureModsDir(root)          // 会顺手建 Mods/GGUF
    assert.ok(fs.existsSync(path.join(mods, 'GGUF')), 'ensureModsDir 应建出 GGUF 子目录')
    // 新布局：Mods/GGUF/<模型>/x.gguf
    fs.mkdirSync(path.join(mods, 'GGUF', 'new-model'), { recursive: true })
    fs.writeFileSync(path.join(mods, 'GGUF', 'new-model', 'new-Q4_K_M.gguf'), 'x')
    // 旧布局：Mods/<模型>/x.gguf 仍要认
    fs.mkdirSync(path.join(mods, 'old-model'), { recursive: true })
    fs.writeFileSync(path.join(mods, 'old-model', 'old-Q4_K_M.gguf'), 'x')
    // 格式目录里没有 gguf 的不该冒出来
    fs.mkdirSync(path.join(mods, 'Strata', 'models', 'qwen4'), { recursive: true })
    const list = scanMods(mods)
    const names = list.map((m) => m.name).sort()
    assert.deepEqual(names, ['new-model', 'old-model'], '实际：' + JSON.stringify(names))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.79 migrateModsLayout + rewriteModsPath：旧模型搬进 GGUF，配置路径同步改写', async () => {
  const { migrateModsLayout, rewriteModsPath } = await import('../lib/mods.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-fmtmig-'))
  try {
    const mods = path.join(root, 'Mods')
    fs.mkdirSync(path.join(mods, 'm1'), { recursive: true })
    fs.writeFileSync(path.join(mods, 'm1', 'm1.gguf'), 'x')
    // 预置一个 ONNX 格式目录：它不该被当成模型，也不该被搬走
    fs.mkdirSync(path.join(mods, 'ONNX'), { recursive: true })
    // 旧 Strata 数据根
    fs.mkdirSync(path.join(root, 'runtimes', 'Strata', 'Strata-data', 'models', 'qwen4'), { recursive: true })
    fs.writeFileSync(path.join(root, 'runtimes', 'Strata', 'Strata-data', 'models', 'qwen4', 'a.strata'), 'x')

    const r = migrateModsLayout(root)
    assert.deepEqual(r.movedGguf, ['m1'])
    assert.ok(r.movedStrata.includes('Mods'), 'Strata 应搬到 Mods/Strata：' + r.movedStrata)
    assert.ok(fs.existsSync(path.join(mods, 'GGUF', 'm1', 'm1.gguf')), 'GGUF 模型要进 Mods/GGUF')
    assert.ok(fs.existsSync(path.join(mods, 'Strata', 'models', 'qwen4', 'a.strata')), 'Strata 数据要进 Mods/Strata')
    assert.ok(!fs.existsSync(path.join(root, 'runtimes', 'Strata', 'Strata-data')), '旧 Strata 目录不应残留')
    // 幂等
    const again = migrateModsLayout(root)
    assert.deepEqual(again.movedGguf, [])

    // 路径改写：旧 → 新；已经是格式目录的原样
    const p = path.join(mods, 'm1', 'm1.gguf')
    assert.equal(rewriteModsPath(p), path.join(mods, 'GGUF', 'm1', 'm1.gguf'))
    assert.equal(rewriteModsPath(path.join(mods, 'GGUF', 'm1', 'm1.gguf')), path.join(mods, 'GGUF', 'm1', 'm1.gguf'))
    assert.equal(rewriteModsPath(path.join(mods, 'Strata', 'models', 'x')), path.join(mods, 'Strata', 'models', 'x'))
    const oldStrata = path.join(root, 'runtimes', 'Strata', 'Strata-data', 'models', 'qwen4', 'a.strata')
    assert.equal(rewriteModsPath(oldStrata), path.join(mods, 'Strata', 'models', 'qwen4', 'a.strata'))
    assert.equal(rewriteModsPath(''), '')
    assert.equal(rewriteModsPath('{model}'), '{model}', '占位符不能被当成路径')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('1.9.79 scanMods 也认 Mods/GGUF 根下的散装 gguf（下载器默认落点）', async () => {
  const { scanMods, ensureModsDir } = await import('../lib/mods.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-loose-'))
  try {
    const mods = ensureModsDir(root)
    fs.writeFileSync(path.join(mods, 'GGUF', 'downloaded-Q4_K_M.gguf'), 'x')
    fs.writeFileSync(path.join(mods, 'legacy-loose.gguf'), 'x')
    const names = scanMods(mods).map((m) => m.file).sort()
    assert.deepEqual(names, ['downloaded-Q4_K_M.gguf', 'legacy-loose.gguf'], '实际：' + JSON.stringify(names))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

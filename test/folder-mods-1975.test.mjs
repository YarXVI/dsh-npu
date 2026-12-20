/**
 * 1.9.75：模型目录改成「一个文件夹 = 一个模型」。
 *
 * 三件事必须成立：
 *   1. mods 根下的文件夹才是一个模型，模型列表显示文件夹名
 *   2. 文件夹里任意位置的 mmproj 都被认出来（不再只认 `mmproj-` 开头）
 *      —— 修复 `Index-Translate-2B.mmproj-f16.gguf` 被当成主模型的 bug
 *   3. mmproj **永远**不会作为可加载模型进列表
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scanMods, findModel, findSiblingMmproj, looksLikeMmprojName, ensureModsDir } from '../lib/mods.mjs'

function tmpDir() {
  // 目录名不能含 mmproj 字样（否则断言路径时会误命中）
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-folder-'))
}

function touch(dir, name, size = 1024) {
  fs.mkdirSync(dir, { recursive: true })
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.alloc(size))
  return p
}

test('文件夹 = 一个模型：列表显示文件夹名', () => {
  const root = tmpDir()
  try {
    const mods = ensureModsDir(root)
    touch(path.join(mods, 'Hy-MT2-1.8B-GGUF'), 'Hy-MT2-1.8B-Q4_K_M.gguf', 2048)
    touch(path.join(mods, 'Ling-3.0-GGUF'), 'Ling-3.0-tiny-Q4_K_M.gguf', 4096)

    const list = scanMods(mods)
    assert.equal(list.length, 2)
    const names = list.map((m) => m.name).sort()
    assert.deepEqual(names, ['Hy-MT2-1.8B-GGUF', 'Ling-3.0-GGUF'], '显示名应该是文件夹名')
    assert.equal(list[0].folder.length > 0, true, '要保留 folder 字段')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('mmproj 在文件名中间也要认出来（Index-Translate 命名）', () => {
  /**
   * 真实踩到的 bug：官方发布的是 `Index-Translate-2B.mmproj-f16.gguf`，
   * 旧版规则 `/^mmproj/i`（必须开头）认不出来 → 637 MB 的投影文件
   * 被当成可加载的主模型进了列表，用户点了直接加载失败。
   */
  assert.ok(looksLikeMmprojName('Index-Translate-2B.mmproj-f16.gguf'), '中间带 mmproj 要认')
  assert.ok(looksLikeMmprojName('mmproj-LFM3-Omni-2B-F16.gguf'), '开头带 mmproj 要认')
  assert.ok(looksLikeMmprojName('xxx-mmproj.gguf'), '结尾带 mmproj 要认')
  assert.ok(!looksLikeMmprojName('WeMM-Embedding-2B-Q4_K_M.gguf'), '主模型不能被误判')

  const root = tmpDir()
  try {
    const folder = path.join(root, 'Index-Translate-2B-GGUF')
    touch(folder, 'Index-Translate-2B.Q4_K_M.gguf', 4096)
    touch(folder, 'Index-Translate-2B.mmproj-f16.gguf', 1024)
    const list = scanMods(root)
    assert.equal(list.length, 1, '一个文件夹只出一个模型')
    const entry = list[0]
    assert.equal(entry.file, 'Index-Translate-2B.Q4_K_M.gguf', '主模型是大的那个')
    assert.equal(entry.mmproj, path.join(folder, 'Index-Translate-2B.mmproj-f16.gguf'), '投影要自动挂上')
    assert.ok(!list.some((m) => /mmproj/i.test(m.file)), 'mmproj 绝不能出现在模型列表里')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('文件夹里只有 mmproj 没有主模型 → 整个文件夹跳过', () => {
  const root = tmpDir()
  try {
    touch(path.join(root, 'broken-GGUF'), 'mmproj-something-f16.gguf', 1024)
    assert.deepEqual(scanMods(root), [], '没有主模型的文件夹不该产生条目')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('文件夹里多个量化版本 → 取最大的当主模型，其余记在 alternateMains', () => {
  const root = tmpDir()
  try {
    const folder = path.join(root, 'Model-GGUF')
    touch(folder, 'Model-Q4_K_M.gguf', 2048)
    touch(folder, 'Model-Q8_0.gguf', 8192)
    const list = scanMods(root)
    assert.equal(list.length, 1)
    assert.equal(list[0].file, 'Model-Q8_0.gguf', '取体积最大的')
    assert.equal(list[0].alternateMains.length, 1, '其他量化版本记下来')
    assert.ok(list[0].alternateMains[0].includes('Q4_K_M'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('文件夹里的非 gguf 文件被忽略（tokenizer / readme / json）', () => {
  const root = tmpDir()
  try {
    const folder = path.join(root, 'Some-GGUF')
    touch(folder, 'Model-Q4_K_M.gguf', 2048)
    touch(folder, 'tokenizer.json', 128)
    touch(folder, 'README.md', 64)
    const list = scanMods(root)
    assert.equal(list.length, 1)
    assert.equal(list[0].file, 'Model-Q4_K_M.gguf')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('根目录散装 gguf 仍然兼容（老用户不用搬家）', () => {
  const root = tmpDir()
  try {
    touch(root, 'Loose-Q4_K_M.gguf', 2048)
    const list = scanMods(root)
    assert.equal(list.length, 1)
    assert.equal(list[0].folder, '', '散装条目没有 folder')
    assert.equal(list[0].name, 'Loose-Q4_K_M', '散装时显示文件名')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('根目录散装 mmproj 一个都不进列表', () => {
  const root = tmpDir()
  try {
    touch(root, 'Loose-Q4_K_M.gguf', 2048)
    touch(root, 'mmproj-whatever-f16.gguf', 1024)
    touch(root, 'Xxx.mmproj-f16.gguf', 1024)
    const list = scanMods(root)
    assert.equal(list.length, 1, '只有主模型进列表')
    assert.ok(!list.some((m) => /mmproj/i.test(m.file)))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('保留目录 flm / runtimes 不当模型文件夹', () => {
  const root = tmpDir()
  try {
    touch(path.join(root, 'flm'), 'some.gguf', 1024)
    touch(path.join(root, 'runtimes'), 'other.gguf', 1024)
    touch(path.join(root, 'Real-GGUF'), 'Real-Q4_K_M.gguf', 2048)
    const list = scanMods(root)
    assert.equal(list.length, 1, 'flm / runtimes 应被跳过')
    assert.equal(list[0].name, 'Real-GGUF')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('findModel 认文件夹名（面板里复制的就是它）', () => {
  const list = [
    { file: 'Hy-MT2-1.8B-Q4_K_M.gguf', name: 'Hy-MT2-1.8B-GGUF', folder: 'Hy-MT2-1.8B-GGUF' },
    { file: 'Ling-Q4_K_M.gguf', name: 'Ling-GGUF', folder: 'Ling-GGUF' },
  ]
  assert.equal(findModel(list, 'Hy-MT2-1.8B-GGUF').folder, 'Hy-MT2-1.8B-GGUF', '按文件夹名要能认')
  assert.equal(findModel(list, 'hy-mt2-1.8b-gguf').folder, 'Hy-MT2-1.8B-GGUF', '大小写不敏感')
  assert.equal(findModel(list, 'Ling').folder, 'Ling-GGUF', '模糊匹配文件夹名')
})

test('findSiblingMmproj：夹心命名也能找到', () => {
  const root = tmpDir()
  try {
    const folder = path.join(root, 'Index-Translate-2B-GGUF')
    const main = touch(folder, 'Index-Translate-2B.Q4_K_M.gguf', 4096)
    const proj = touch(folder, 'Index-Translate-2B.mmproj-f16.gguf', 1024)
    assert.equal(findSiblingMmproj(main), proj, '夹心 mmproj 也要能找到')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('真实 mods 目录形状：五个文件夹各出一个模型', () => {
  const root = tmpDir()
  try {
    const mods = ensureModsDir(root)
    // 复刻对端的真实布局
    touch(path.join(mods, 'Hy-MT2-1.8B-GGUF'), 'Hy-MT2-1.8B-Q4_K_M.gguf', 1081)
    touch(path.join(mods, 'Index-Translate-2B-GGUF'), 'Index-Translate-2B.Q4_K_M.gguf', 1251)
    touch(path.join(mods, 'Index-Translate-2B-GGUF'), 'Index-Translate-2B.mmproj-f16.gguf', 637)
    touch(path.join(mods, 'LFM3-Omni-2B-GGUF'), 'LFM3-Omni-2B-Q4_K_M.gguf', 1049)
    touch(path.join(mods, 'LFM3-Omni-2B-GGUF'), 'mmproj-LFM3-Omni-2B-F16.gguf', 906)
    touch(path.join(mods, 'Ling-GGUF'), 'Ling-I-Compact.gguf', 3800)
    touch(path.join(mods, 'WeMM-Embedding-2B-GGUF'), 'WeMM-Embedding-2B-Q4_K_M.gguf', 1488)
    touch(path.join(mods, 'WeMM-Embedding-2B-GGUF'), 'mmproj-WeMM-Embedding-2B-BF16.gguf', 640)

    const list = scanMods(mods)
    assert.equal(list.length, 5, '五个文件夹 → 五个模型')
    const byFolder = Object.fromEntries(list.map((m) => [m.folder, m]))
    assert.ok(byFolder['Index-Translate-2B-GGUF'].mmproj.includes('mmproj'), 'Index 的投影要配上')
    assert.ok(byFolder['LFM3-Omni-2B-GGUF'].mmproj.includes('mmproj'), 'LFM3 的投影要配上')
    assert.equal(byFolder['Hy-MT2-1.8B-GGUF'].mmproj, '', '纯文本模型无投影')
    assert.equal(byFolder['Ling-GGUF'].mmproj, '', '纯文本模型无投影')
    // WeMM 的投影会被找到 —— 拦截在 config 层的 embed 判断（见 config 测试）
    assert.ok(byFolder['WeMM-Embedding-2B-GGUF'].mmproj.includes('mmproj'), '工具层照实给')
    assert.ok(!list.some((m) => /mmproj/i.test(m.file)), 'mmproj 绝不能作为模型出现')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

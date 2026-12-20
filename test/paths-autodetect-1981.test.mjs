/**
 * 1.9.81：路径自探测（用户要求「不允许路径或目标变量写死，必须以自探测 / 数据根为第一目的地」）。
 *
 * 覆盖：
 *   1. 数据根不靠猜盘符（源码级防回归）；
 *   2. DSH_NPU_DATA 与「像数据根」的历史目录会被采纳；
 *   3. Strata 的组件目录从 <Strata 根>/components 自探测；
 *   4. run config 在 <Strata 根>/launch/ 下自探测；
 *   5. dxdiag 临时文件跟着数据根走，不写系统 temp。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDataRoot } from '../lib/config.mjs'
import { strataComponentsDir, strataServeConfigPath } from '../lib/strata.mjs'
import { detectDxdiagVram } from '../lib/detect.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8')

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-paths-')) }

test('1.9.81：数据根候选里不允许写死盘符', () => {
  const src = read('lib/config.mjs')
  // 形如 candidates.push('D:\\xxx') 的字面量一律不许出现
  const bad = src.split(/\r?\n/).filter((line) => /candidates\.push\('[A-Z]:/.test(line))
  assert.deepEqual(bad, [], '数据根不允许猜盘符：' + bad.join(' | '))
})

test('1.9.81：DSH_NPU_DATA 指向的目录会被采纳（自探测优先）', () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'mods'), { recursive: true })
  const prev = process.env.DSH_NPU_DATA
  process.env.DSH_NPU_DATA = dir
  try {
    const cfgFile = path.join(tmp(), '.dsh', 'dsh-npu.json')
    assert.equal(resolveDataRoot(cfgFile, ''), dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_NPU_DATA
    else process.env.DSH_NPU_DATA = prev
  }
})

test('1.9.81：Strata 组件目录从 <Strata 根>/components 自探测（不是 %LOCALAPPDATA%）', () => {
  const dataRoot = tmp()
  const strataRoot = path.join(dataRoot, 'runtimes', 'Strata')
  const root = path.join(strataRoot, 'terminal', '1.0.0')
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '')
  const components = path.join(strataRoot, 'components')
  fs.mkdirSync(path.join(components, 'shapes'), { recursive: true })
  assert.equal(strataComponentsDir({ root }, {}), components)
  // 显式环境变量优先
  const explicit = path.join(tmp(), 'my-components')
  fs.mkdirSync(explicit, { recursive: true })
  assert.equal(strataComponentsDir({ root }, { STRATA_COMPONENTS_DIR: explicit }), explicit)
  // 没有组件目录时不瞎猜
  assert.equal(strataComponentsDir({ root: path.join(tmp(), 'nope') }, {}), '')
})

test('1.9.81：run config 在 <Strata 根>/launch/<preset>.json 自探测', () => {
  const dataRoot = tmp()
  const strataRoot = path.join(dataRoot, 'runtimes', 'Strata')
  const root = path.join(strataRoot, 'terminal', '1.0.0')
  const launch = path.join(strataRoot, 'launch')
  fs.mkdirSync(launch, { recursive: true })
  fs.writeFileSync(path.join(launch, 'dsh-chat.json'), '{}')
  assert.equal(strataServeConfigPath({ root }, 'dsh-chat'), path.join(launch, 'dsh-chat.json'))
  // 不存在时给出同一位置的路径（由调用方读文件失败后回退 launch）
  assert.equal(strataServeConfigPath({ root }, 'nope'), path.join(launch, 'nope.json'))
})

test('1.9.81：dxdiag 临时文件跟着数据根走，不写系统 temp', async () => {
  const cacheDir = tmp()
  let seen = ''
  const mockExec = (cmd, args, opts, cb) => {
    seen = String(args[1])
    try { fs.writeFileSync(args[1], '') } catch { /* ignore */ }
    if (typeof cb === 'function') cb(null)
  }
  await detectDxdiagVram({ execFile: mockExec, tmpDir: path.join(cacheDir, '.cache', 'tmp') })
  assert.ok(seen.startsWith(path.join(cacheDir, '.cache', 'tmp')), '临时文件应落在数据根：' + seen)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigStore, DEFAULTS, HYBRID_DEFAULTS, RUNTIME_IDS, BACKEND_PREFS,
  applyPatch, migrateLegacy, normalizeConfig, publicConfig, readJsonFile,
} from '../lib/config.mjs'

function fixture(t, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-config-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'config.json')
  if (raw !== undefined) fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw))
  return { dir, file, store: new ConfigStore({ file }) }
}

test('save 先持久化新配置，成功后才更新内存和 revision', (t) => {
  const { file, store } = fixture(t, { schema: 2, displayName: '旧配置' })
  const prev = store.load().config
  const revision = store.revision()
  const persist = store.persist.bind(store)
  t.mock.method(store, 'persist', (next) => {
    assert.equal(store.config, prev)
    assert.equal(next.displayName, '新配置')
    return persist(next)
  })
  const saved = store.save({ displayName: '新配置', runtimeEnabled: false })
  assert.equal(readJsonFile(file).displayName, '新配置')
  assert.equal(readJsonFile(file).runtimeEnabled, false)
  assert.equal(store.get(), saved.config)
  assert.notEqual(saved.revision, revision)
})

test('原子落盘失败时保留内存、warnings、revision 和原文件，并清理临时文件', (t) => {
  const { dir, file, store } = fixture(t, { schema: 2, displayName: '旧配置' })
  store.load()
  const config = store.config
  const warnings = store.warnings
  const revision = store.revision()
  const original = fs.readFileSync(file, 'utf8')
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('模拟磁盘拒绝写入'), { code: 'EACCES' }) })
  assert.throws(() => store.save({ displayName: '不应生效', backendPref: '错误值' }), /模拟磁盘拒绝写入/)
  assert.equal(store.config, config)
  assert.equal(store.warnings, warnings)
  assert.equal(store.revision(), revision)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(fs.readdirSync(dir), ['config.json'])
})

for (const raw of ['{broken', '', 'null', '[]', '123', '"文本"']) {
  test(`load 拒绝损坏或非对象配置并保留原文件：${JSON.stringify(raw)}`, (t) => {
    const { dir, file, store } = fixture(t, raw)
    assert.throws(() => store.load(), (e) => e.message.includes(file) && /原文件已保留/.test(e.message))
    assert.equal(store.config, null)
    assert.equal(fs.readFileSync(file, 'utf8'), raw)
    assert.deepEqual(fs.readdirSync(dir), ['config.json'])
  })
}

test('读取权限错误不是空配置，不尝试写入', (t) => {
  const { file, store } = fixture(t, { schema: 2 })
  const original = fs.readFileSync.bind(fs)
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('模拟读取权限错误'), { code: 'EACCES' })
    return original(target, ...args)
  })
  const persist = t.mock.method(store, 'persist', () => assert.fail('不可写盘'))
  assert.throws(() => store.load(), /无法读取配置文件.*原文件未覆盖/)
  assert.equal(persist.mock.callCount(), 0)
})

for (const schema of [undefined, 1]) {
  test(`旧配置 schema=${schema} 不被默认 schema 遮蔽，先备份再迁移 flmSlots`, (t) => {
    // 1.9.16：exePath 与 flmExe 都用**真实存在**的文件。
    // 本测试只关心 schema 迁移（v1 的 exePath → v2 的 flmExe），
    // 不该被「失效路径清理」顺带清掉——那条逻辑有自己的测试覆盖。
    const legacy = { schema, backendPref: 'flm', exePath: process.execPath, flmExe: process.execPath, flmSlots: [{ id: 'old', model: 'old:1b' }] }
    const { file } = fixture(t, legacy)
    const store = new ConfigStore({ file, defaults: { schema: 2 } })
    const original = fs.readFileSync(file, 'utf8')
    const loaded = store.load()
    assert.equal(loaded.migrated, true)
    assert.equal(fs.readFileSync(loaded.backupFile, 'utf8'), original)
    assert.equal(loaded.config.schema, 2)
    assert.equal(loaded.config.mode, 'npu')
    assert.equal(loaded.config.flmExe, process.execPath)
    assert.equal(loaded.config.slots[0].model, 'old:1b')
    assert.equal(loaded.config.slots[0].backend, 'flm')
    assert.equal('flmSlots' in loaded.config, false)
    assert.equal(readJsonFile(file).slots[0].id, 'old')
    assert.equal(store.load().migrated, false)
  })
}

test('迁移保留新旧槽位且去掉相同模型或 id 的旧槽位', () => {
  const result = migrateLegacy({
    slots: [{ id: 'new', backend: 'flm', model: 'new:1b' }],
    flmSlots: [{ id: 'duplicate', model: 'new:1b' }, { id: 'other', model: 'other:1b' }],
  })
  assert.deepEqual(result.config.slots.map((s) => s.id), ['new', 'other'])
})

test('迁移备份失败必须中止，不写配置、不更新内存', (t) => {
  const { dir, file, store } = fixture(t, { flmSlots: [{ model: 'legacy' }] })
  const original = fs.readFileSync(file, 'utf8')
  t.mock.method(fs, 'copyFileSync', () => { throw new Error('模拟备份失败') })
  const persist = t.mock.method(store, 'persist', () => assert.fail('备份失败不可写盘'))
  assert.throws(() => store.load(), /备份失败.*已中止迁移.*原文件未覆盖/)
  assert.equal(persist.mock.callCount(), 0)
  assert.equal(store.config, null)
  assert.equal(store.migrated, false)
  assert.equal(store.backupFile, '')
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(fs.readdirSync(dir), ['config.json'])
})

test('迁移写盘失败保留原文件和已经完成的备份', (t) => {
  const { dir, file, store } = fixture(t, { schema: 1, flmSlots: [{ model: 'legacy' }] })
  const original = fs.readFileSync(file, 'utf8')
  t.mock.method(store, 'persist', () => { throw new Error('模拟迁移写盘失败') })
  assert.throws(() => store.load(), /模拟迁移写盘失败/)
  assert.equal(store.config, null)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  const backups = fs.readdirSync(dir).filter((name) => name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), original)
})

test('缺失配置可返回默认值，真实空对象配置仍须备份后迁移', (t) => {
  const missing = fixture(t)
  assert.deepEqual(readJsonFile(missing.file), {})
  assert.equal(missing.store.load().migrated, false)
  assert.equal(fs.existsSync(missing.file), false)
  const empty = fixture(t, {})
  const loaded = empty.store.load()
  assert.equal(loaded.migrated, true)
  assert.equal(fs.readFileSync(loaded.backupFile, 'utf8'), '{}')
})

test('首次物化默认配置时持久化失败要抛出，不提交内存', (t) => {
  const { file } = fixture(t)
  const store = new ConfigStore({ file, defaults: { runtimeEnabled: false } })
  t.mock.method(store, 'persist', () => { throw new Error('模拟首次写盘失败') })
  assert.throws(() => store.load(), /模拟首次写盘失败/)
  assert.equal(store.config, null)
  assert.equal(fs.existsSync(file), false)
})

test('runtimeEnabled 默认 true，但不预加载槽位或默认打开 hybrid', () => {
  const { config } = normalizeConfig({})
  assert.equal(DEFAULTS.runtimeEnabled, true)
  assert.equal(config.runtimeEnabled, true)
  assert.equal(HYBRID_DEFAULTS.enabled, false)
  assert.equal(config.hybrid.enabled, false)
  assert.deepEqual(config.slots, [])
  assert.equal(normalizeConfig({ runtimeEnabled: false }).config.runtimeEnabled, false)
  assert.equal(normalizeConfig({ runtimeEnabled: 'false' }).config.runtimeEnabled, true)
  const legacy = normalizeConfig({ mode: 'hybrid', hybrid: { enabled: true, mode: 'route' } }).config
  assert.equal(legacy.mode, 'auto')
  assert.equal(legacy.hybrid.enabled, false)
  assert.equal(legacy.hybrid.mode, 'oga')
  assert.equal(legacy.legacyHybrid.mode, 'route')
})

test('runtimePaths 仅保留四个独立键，拒绝不安全路径和非字符串值', () => {
  const { config, warnings } = normalizeConfig({ runtimePaths: {
    flm: '  D:/runtime/flm.exe  ',
    'llamacpp-vulkan': '//server/share/llama.exe',
    'llamacpp-rocm': 'C:/Windows/System32/llama.exe',
    'llamacpp-cuda': { exe: 'cuda.exe' },
    unknown: 'other.exe',
  } })
  assert.deepEqual(Object.keys(config.runtimePaths), RUNTIME_IDS)
  assert.equal(config.runtimePaths.flm, 'D:/runtime/flm.exe')
  for (const id of RUNTIME_IDS.slice(1)) assert.equal(config.runtimePaths[id], '')
  assert.equal(warnings.filter((w) => w.startsWith('runtimePaths.')).length, 3)
  for (const unsafe of ['cmd.exe', 'D:/tools/powershell.exe', 'D:/bad\u0000.exe']) {
    assert.equal(normalizeConfig({ runtimePaths: { flm: unsafe } }).config.runtimePaths.flm, '')
  }
  const distinct = Object.fromEntries(RUNTIME_IDS.map((id) => [id, `D:/${id}/server.exe`]))
  assert.deepEqual(normalizeConfig({ runtimePaths: distinct }).config.runtimePaths, distinct)
})

test('backendPref 支持 auto、四个运行时和 amd-hybrid，未知值回退并告警', () => {
  for (const backendPref of BACKEND_PREFS) assert.equal(normalizeConfig({ backendPref }).config.backendPref, backendPref)
  const invalid = normalizeConfig({ backendPref: 'invalid' })
  assert.equal(invalid.config.backendPref, 'auto')
  assert.ok(invalid.warnings.some((w) => w.includes('backendPref')))
})

test('applyPatch 深合并 runtimePaths，按 id 保留槽位字段且不污染新槽位', () => {
  const prev = {
    runtimePaths: { flm: 'D:/flm.exe', 'llamacpp-cuda': 'D:/cuda.exe' },
    slots: [{ id: 'old', model: 'old', backend: 'flm', args: ['serve'], serveModel: 'old', enabled: false }],
  }
  const next = applyPatch(prev, {
    runtimePaths: { 'llamacpp-vulkan': 'D:/vulkan.exe' },
    slots: [{ id: 'new', model: 'new.gguf', backend: 'llamacpp-vulkan' }, { id: 'old', name: '更新' }, { model: '无 id' }],
  })
  assert.deepEqual(next.runtimePaths, { ...prev.runtimePaths, 'llamacpp-vulkan': 'D:/vulkan.exe' })
  assert.equal('args' in next.slots[0], false)
  assert.equal('serveModel' in next.slots[0], false)
  assert.equal('enabled' in next.slots[0], false)
  assert.deepEqual(next.slots[1].args, ['serve'])
  assert.equal(next.slots[1].enabled, false)
  assert.equal('args' in next.slots[2], false)
  assert.equal(prev.slots[0].name, undefined)
  assert.equal(prev.runtimePaths['llamacpp-vulkan'], undefined)
})

test('runtimePaths 默认与磁盘值深合并，publicConfig 返回独立副本', (t) => {
  const { file } = fixture(t, { schema: 2, runtimeEnabled: false, runtimePaths: { 'llamacpp-cuda': 'D:/cuda.exe' } })
  const store = new ConfigStore({ file, defaults: { runtimePaths: { flm: 'D:/flm.exe' } } })
  const { config } = store.load()
  const view = publicConfig(config, { isFile: () => false })
  assert.equal(view.runtimeEnabled, false)
  assert.equal(view.runtimePaths.flm, 'D:/flm.exe')
  assert.equal(view.runtimePaths['llamacpp-cuda'], 'D:/cuda.exe')
  view.runtimePaths.flm = 'changed'
  assert.equal(config.runtimePaths.flm, 'D:/flm.exe')
  store.save({ runtimePaths: { 'llamacpp-rocm': 'D:/rocm.exe' } })
  assert.equal(readJsonFile(file).runtimePaths.flm, 'D:/flm.exe')
  assert.equal(readJsonFile(file).runtimePaths['llamacpp-rocm'], 'D:/rocm.exe')
})

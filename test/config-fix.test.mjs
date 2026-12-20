/**
 * 审计修复回归（T3 config-health）：
 *   - R-04  ConfigStore.save() 先更新内存再落盘，两次 save 后磁盘 = 最新
 *   - R-02/P0-C 占位 token 视为未设置、弱 token 保留但 warning
 *   - R-14  dataRoot 兜底不再落到 ~/.dsh，改 %LOCALAPPDATA%/dsh-npu
 *   - HC-03 revision（12 hex、不落盘）与 configDrift（双平面差异）
 *   - HC-05 providerModels 按 id 去重；dispose 幂等 / dispose 后不再注册
 *   - DEP-05/R-01/R-02/DEP-06 health 新增 security/job/panel 三项
 *   - PA-11 argsForSlot(dataRoot) 工厂（按 backend 选模板；文件缺失回 null）
 *
 * 全部在 os.tmpdir() 的临时目录里跑：显式传 configFile / dataRoot，
 * 绝不写真实 `~/.dsh`（本机真实 profile 配置不在测试范围内）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ConfigStore, configDrift, defaultDataRoot, detectLanIPv4, isLoopbackHost, normalizeConfig,
  publicConfig, resolveDataRoot, sanitizeApiToken,
} from '../lib/config.mjs'
import { providerModels, createProviderManager } from '../lib/provider.mjs'
import { createProbe, HEALTH_IDS } from '../lib/probe.mjs'
import { argsForSlot, startupArgsFile } from '../lib/startup-args.mjs'

const STRONG_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

function tmpDir(prefix = 'dsh-npu-fix-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 临时目录 + 无论成败都清理 */
function withTmp(fn) {
  const dir = tmpDir()
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
}

/* ------------------------------------------------------------------ R-04 */

test('R-04 save()：先更新内存再落盘；两次 save 后磁盘 = 最新配置', () => withTmp((dir) => {
  const file = path.join(dir, 'dsh-npu.json')
  const store = new ConfigStore({ file, log: () => {} })
  store.load()

  store.save({ frontPort: 60001 })
  const afterFirst = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(afterFirst.frontPort, 60001, '第一次 save 后磁盘就必须是新端口（旧实现是 52630）')

  const r = store.save({ apiToken: STRONG_TOKEN })
  const afterSecond = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(afterSecond.frontPort, 60001, '第二次 save 不能丢掉上一次的端口')
  assert.equal(afterSecond.apiToken, STRONG_TOKEN, '第二次 save 的 token 必须立即落盘')
  assert.equal(store.get().apiToken, STRONG_TOKEN)
  assert.equal(r.revision, store.revision())
  assert.match(r.revision, /^[0-9a-f]{12}$/)
  assert.equal('rev' in afterSecond, false, 'revision 只存在于内存，不落盘')
}))

/* ------------------------------------------------- R-02 / P0-C 弱 token */

test('R-02/P0-C：占位 token 按未设置处理，弱 token 保留值并产生 warning', () => withTmp((dir) => {
  const file = path.join(dir, 'dsh-npu.json')
  const store = new ConfigStore({ file, log: () => {} })
  store.load()

  const r = store.save({ lanAccess: true, apiToken: 'null' })
  assert.equal(store.get().apiToken, '', '字符串 "null" 不能再当 token')
  assert.ok(r.warnings.some((w) => /占位值/.test(w)), `应有占位值 warning：${r.warnings.join(' | ')}`)
  assert.ok(r.warnings.some((w) => /null/.test(w)))
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiToken, '')

  const weak = store.save({ lanAccess: false, apiToken: 'abc123' })
  assert.equal(store.get().apiToken, 'abc123', '弱 token 保留原值（不静默清空）')
  assert.ok(weak.securityNotices.some((w) => /过弱/.test(w)), `应有弱 token 安全提示：${weak.securityNotices.join(' | ')}`)
  assert.equal(weak.warnings.some((w) => /过弱/.test(w)), false, '弱 token 是安全提示，不是自动修正')
  assert.ok(weak.config.securityNotices.some((w) => /过弱/.test(w)))
  assert.equal(weak.config.configWarnings.some((w) => /过弱/.test(w)), false)

  const lanNoToken = normalizeConfig({ lanAccess: true, apiToken: '' })
  assert.ok(lanNoToken.securityNotices.some((w) => /局域网/.test(w)))
  assert.equal(lanNoToken.warnings.some((w) => /局域网/.test(w)), false, '局域网暴露提示不混入 configWarnings')

  // 纯函数契约
  for (const raw of [null, undefined, true, false, 'null', 'undefined', 'true', 'false', '   ']) {
    assert.equal(sanitizeApiToken(raw).token, '', `占位值应视为空：${String(raw)}`)
  }
  assert.deepEqual(sanitizeApiToken(STRONG_TOKEN), { token: STRONG_TOKEN, weak: false, reason: 'strong' })
  assert.equal(sanitizeApiToken('short').weak, true)
  assert.equal(sanitizeApiToken('short').token, 'short')
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
}))

/* ----------------------------------------------------------- R-14 dataRoot */

test('1.9.79：dataRoot 兜底在 DSH 配置目录的子目录里，不再默认写 %LOCALAPPDATA%', () => withTmp((dir) => {
  const prev = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
  try {
    /**
     * 用户要求（1.9.79）：「框架和模型只按 <dataRoot>/runtimes 与 <dataRoot>/Mods 分类，
     * 不允许默认写入 user 的 appdata」。所以兜底从 `%LOCALAPPDATA%/dsh-npu` 改成
     * DSH 配置目录下的子目录 —— 注意是**子目录**，不是 `.dsh` 本身（R-14 当初把兜底
     * 挪出 `.dsh` 就是为了别把 mods/runtimes/logs 建进配置目录，这条仍然成立）。
     */
    const fallback = defaultDataRoot()
    assert.equal(fallback, path.join(os.homedir(), '.dsh', 'dsh-npu-data'))
    assert.equal(fallback.toLowerCase().includes('appdata'), false, '兜底不能再指向 AppData：' + fallback)

    // 临时 configFile 在 <tmp>/.dsh 下：兜底不能是配置文件目录本身
    const configFile = path.join(dir, '.dsh', 'dsh-npu.json')
    const resolved = resolveDataRoot(configFile, '')
    assert.notEqual(resolved, path.dirname(configFile), '兜底不能返回 ~/.dsh（配置文件目录）')
    // 解析结果可能是本机已存在的历史数据根（如 D:\dsh-npu-data）—— 只要求它不是
    // 配置文件目录本身（那是 R-14 的红线），且名字能看出是数据根。
    // 结果只可能是"兜底 %LOCALAPPDATA%/dsh-npu"或本机已存在的历史数据根（如 D:\dsh-npu-data），
    // 两者都不是 ~/.dsh；给出 fallback 的确定性断言。
    assert.ok(
      resolved === fallback || resolved.toLowerCase().includes('dsh-npu-data'),
      `非预期数据根：${resolved}`,
    )

    // 显式 dataRoot 仍然最优先（保持现有语义）
    const explicit = path.join(dir, 'my-data')
    fs.mkdirSync(explicit, { recursive: true })
    assert.equal(resolveDataRoot(configFile, explicit), explicit)

    // 配置目录旁的 dsh-npu-data 仍会被自动采纳（config-merge.test.mjs 语义）
    const legacy = path.join(path.dirname(configFile), 'dsh-npu-data')
    fs.mkdirSync(path.join(legacy, 'mods'), { recursive: true })
    assert.equal(resolveDataRoot(configFile, ''), legacy)
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prev
  }
}))

/* ---------------------------------------------------- revision / configDrift */

test('revision：稳定、随业务配置变化、不落盘、重载后一致', () => withTmp((dir) => {
  const file = path.join(dir, 'dsh-npu.json')
  const store = new ConfigStore({ file, log: () => {} })
  store.load()
  const a = store.revision()
  assert.match(a, /^[0-9a-f]{12}$/)
  assert.equal(store.revision(), a, '无变更时 revision 必须稳定')

  store.save({ displayName: '改个名字' })
  const b = store.revision()
  assert.notEqual(b, a, '业务配置变化后 revision 必须变化')
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(disk.rev, undefined, 'rev 不落盘')
  assert.equal(disk.displayName, '改个名字')

  // 从磁盘重新加载：持久化字段相同 → revision 相同（乐观并发跨启动有效）
  const store2 = new ConfigStore({ file, log: () => {} })
  store2.load()
  assert.equal(store2.revision(), b)
}))

test('HC-03 configDrift：检出 patch 默认与磁盘不一致的业务键', () => withTmp((dir) => {
  const file = path.join(dir, 'dsh-npu.json')
  fs.writeFileSync(file, JSON.stringify({
    schema: 2,
    lanAccess: true,
    bindHost: '192.168.1.6',
    exePath: 'C:/tools/flm.exe',
    dataRoot: 'D:/dsh-npu-data',
    updateMirror: 'https://mirror.example/',
    displayName: 'same',
  }))
  const defaults = {
    configFile: file,
    logFile: '',
    lanAccess: false,
    bindHost: '127.0.0.1',
    exePath: 'flm',
    displayName: 'same',
    dataRoot: '',            // 空默认 = "没意见"（机器本地自动发现不算漂移）
    updateMirror: '',        // 同上
    slots: [],
  }
  const drift = configDrift(file, defaults)
  assert.ok(drift.includes('lanAccess'), `应检出 lanAccess：${drift.join(',')}`)
  assert.ok(drift.includes('exePath'), `应检出 exePath：${drift.join(',')}`)
  assert.equal(drift.includes('bindHost'), false, 'bindHost 由 lanAccess 派生，不参与漂移')
  assert.equal(drift.includes('displayName'), false)
  assert.equal(drift.includes('configFile'), false, '内部键不参与漂移')
  assert.equal(drift.includes('dataRoot'), false, '空默认值视为没意见')
  assert.equal(drift.includes('updateMirror'), false)

  // 也接受已解析对象；相同值不算漂移
  assert.deepEqual(configDrift({ lanAccess: true }, { lanAccess: false }), ['lanAccess'])
  assert.deepEqual(configDrift({ lanAccess: false }, { lanAccess: false }), [])

  // ConfigStore.drift() 是 index.js state 用的入口
  const store = new ConfigStore({ file, defaults, log: () => {} })
  store.load()
  const storeDrift = store.drift()
  assert.ok(storeDrift.includes('lanAccess'))
  assert.ok(storeDrift.includes('exePath'))
  assert.equal(storeDrift.includes('configFile'), false)
}))

/* ---------------------------------------------------------------- publicConfig */

test('publicConfig 新增 rev/exposure/lanAccess/tokenHint，token 只露后 4 位与长度', () => {
  const strong = normalizeConfig({ lanAccess: true, apiToken: STRONG_TOKEN }).config
  const pub = publicConfig(strong, { rev: 'abcdef123456' })
  assert.equal(pub.rev, 'abcdef123456')
  assert.equal(pub.exposure.lanOpen, true)
  assert.equal(pub.exposure.lanAccess, true)
  assert.equal(pub.exposure.hasToken, true)
  assert.equal(pub.exposure.tokenWeak, false)
  assert.equal(pub.exposure.plaintextRisk, true)
  assert.match(pub.exposure.bindHost, /^\d{1,3}(\.\d{1,3}){3}$|^127\.0\.0\.1$/)
  assert.equal(pub.tokenHint, `••••${STRONG_TOKEN.slice(-4)}（${STRONG_TOKEN.length}B）`)
  assert.equal(pub.hasApiToken, true)
  assert.equal(pub.apiToken, '••••••')

  const loop = publicConfig(normalizeConfig({ lanAccess: false, apiToken: '' }).config, {})
  assert.equal(loop.exposure.lanOpen, false)
  assert.equal(loop.exposure.lanAccess, false)
  assert.equal(loop.exposure.plaintextRisk, false)
  assert.equal(loop.exposure.hasToken, false)
  assert.equal(loop.bindHost, '127.0.0.1')
  assert.equal(loop.tokenHint, '')

  const weak = publicConfig(normalizeConfig({ lanAccess: true, apiToken: 'abc' }).config, {})
  assert.equal(weak.exposure.hasToken, true)
  assert.equal(weak.exposure.tokenWeak, true)
})

/* ------------------------------------------- 1.1.0 局域网访问开关（lanAccess） */

test('lanAccess：默认仅本机；打开后自动探测本机 IPv4；旧的 0.0.0.0 收敛为关', () => {
  const def = normalizeConfig({})
  assert.equal(def.config.lanAccess, false)
  assert.equal(def.config.bindHost, '127.0.0.1')

  const legacy = normalizeConfig({ bindHost: '0.0.0.0' })
  assert.equal(legacy.config.lanAccess, false, '升级不自动暴露到局域网')
  assert.equal(legacy.config.bindHost, '127.0.0.1')
  assert.ok(legacy.warnings.some((w) => /0\.0\.0\.0/.test(w)), '应提示旧的 0.0.0.0 已收敛')

  const on = normalizeConfig({ lanAccess: true })
  assert.equal(on.config.lanAccess, true)
  const detected = detectLanIPv4()
  if (detected) {
    assert.equal(on.config.bindHost, detected, '打开开关后自动绑定本机 IPv4')
    assert.equal(isLoopbackHost(on.config.bindHost), false)
  } else {
    assert.equal(on.config.bindHost, '127.0.0.1', '没有 IPv4 时回退 loopback')
    assert.ok(on.warnings.some((w) => /没探测到可用 IPv4/.test(w)))
  }

  // 具体 IP 的旧配置视为开（并提示不再写死地址）
  const fixed = normalizeConfig({ bindHost: '192.168.1.6' })
  assert.equal(fixed.config.lanAccess, true)
  assert.ok(fixed.warnings.some((w) => /由「局域网访问」开关接管/.test(w)))
})

test('1.2.0 lanNoAuth：局域网免 Token（仅推理）默认关，显式打开后无 token 也有明确 warn', () => {
  const off = normalizeConfig({ lanAccess: true })
  assert.equal(off.config.lanNoAuth, false)
  assert.ok(off.securityNotices.some((w) => /未设置 apiToken/.test(w)), '默认仍是 fail-closed 安全提示')
  assert.equal(off.warnings.some((w) => /未设置 apiToken/.test(w)), false)

  const on = normalizeConfig({ lanAccess: true, lanNoAuth: true })
  assert.equal(on.config.lanNoAuth, true)
  assert.equal(on.config.apiToken, '')
  assert.ok(on.securityNotices.some((w) => /局域网免 Token（仅推理）/.test(w)), '必须持续提示算力开放风险')
  assert.equal(on.warnings.some((w) => /局域网免 Token（仅推理）/.test(w)), false, '安全提示不能伪装成自动修正')
  assert.deepEqual(on.config.configWarnings, [], '未改动配置时 configWarnings 应为空')
  assert.deepEqual(on.config.securityNotices, on.securityNotices, 'securityNotices 独立落盘字段')

  const pub = publicConfig(on.config, {})
  assert.equal(pub.exposure.lanNoAuth, true)
  assert.equal(pub.lanNoAuth, true, 'publicConfig 顶层也必须投影 lanNoAuth（面板 draft 直接读它）')
  assert.equal(pub.exposure.lanOpen, true)

  // 回环下 lanNoAuth 无意义但不报错
  const loop = normalizeConfig({ lanAccess: false, lanNoAuth: true })
  assert.equal(loop.config.lanNoAuth, true)
  assert.equal(loop.config.bindHost, '127.0.0.1')
})

/* ------------------------------------------------------- HC-05 provider */

test('HC-05 providerModels：按 id 首次出现去重（防宿主 INVALID_CATALOG）', () => {
  const models = providerModels({
    slots: [
      { id: 'a', model: 'm1', enabled: true },
      { id: 'b', model: 'm1', enabled: true },     // 同模型第二槽位：不能重复上报
      { id: 'c', model: 'm2', enabled: true },
      { id: 'd', model: 'm3', enabled: false },    // 停用槽位不进清单
      { id: 'e', model: '', enabled: true },
      { id: 'f', model: 'm4', llm: false },        // 非 LLM 槽位不进清单
    ],
  })
  assert.deepEqual(models.map((m) => m.id), ['m1', 'm2'])
  assert.equal(new Set(models.map((m) => m.id)).size, models.length)
})

test('provider manager：dispose 幂等，dispose 后 refresh 不再向宿主注册', () => {
  let registrations = 0
  let released = 0
  let slots = [{ model: 'm1', enabled: true }]
  const mgr = createProviderManager({
    ctx: { llm: { registerAdapter() { registrations += 1; return () => { released += 1 } } } },
    getConfig: () => ({ provider: 'npu-local', slots }),
    getBaseURL: () => 'http://127.0.0.1:1',
    log: () => {},
  })
  // 1.5.0 新增签名缓存：配置签名不变时 refresh 复用 adapter，不重复注册/释放
  mgr.refresh()
  mgr.refresh()
  assert.equal(registrations, 1, '签名不变时不应重复注册（1.5.0 签名缓存）')
  assert.equal(released, 0, '签名不变时不应释放旧 adapter')
  assert.equal(mgr.hasAdapter(), true)

  // 签名变化（槽位模型改名）才重建：注册 +1，旧 adapter 释放 +1
  slots = [{ model: 'm2', enabled: true }]
  mgr.refresh()
  assert.equal(registrations, 2, '配置签名变化必须重建 adapter')
  assert.equal(released, 1, '重建时应释放上一个 adapter')
  assert.deepEqual(mgr.models().map((m) => m.id), ['m2'])

  mgr.dispose()
  mgr.dispose() // 幂等
  assert.equal(mgr.isDisposed(), true)
  assert.equal(mgr.hasAdapter(), false)
  assert.equal(released, 2, 'dispose 只释放一次（幂等）')

  const r = mgr.refresh()
  assert.equal(registrations, 2, 'dispose 后不能再注册')
  assert.equal(r.adapter, null)
})

/* ------------------------------------------------- probe security/job/panel */

test('health：security/job/panel 三项在有/无条件下状态正确（旧调用方不传新钩子也不报错）', () => withTmp(async (dir) => {
  const baseCfg = { schema: 2, bindHost: '127.0.0.1', apiToken: '', dataRoot: dir, slots: [], configWarnings: [] }
  const make = (over = {}) => createProbe({
    configFile: () => path.join(dir, 'dsh-npu.json'),
    getConfig: () => ({ ...baseCfg, ...(over.cfg || {}) }),
    getBackend: () => ({ runtimeRoot: path.join(dir, 'runtimes'), listModels: () => [] }),
    getSupervisor: () => ({ frontURL: '', status: () => ({ jobObject: over.job === undefined ? true : over.job }) }),
    getLogFile: () => '',
    getHybrid: () => null,
    getModels: async () => ({ flm: [], gguf: [] }),
    detect: async () => ({ available: true, npus: [{ name: 'NPU' }], gpus: [{ name: 'GPU', vendor: 'amd' }] }),
    checkPort: async () => true,
    getPanelMounted: over.panel === undefined ? (() => true) : (() => over.panel),
    getSecurity: over.security,
    getConfigDrift: () => over.drift || [],
    cacheMs: 0,
  })
  const item = (res, id) => res.items.find((x) => x.id === id)

  // 1) 全绿基线：回环 + Job 启用 + 面板已挂载；item 顺序与 HEALTH_IDS 一致
  const base = await make().health({ force: true })
  assert.deepEqual(base.items.map((x) => x.id), HEALTH_IDS)
  for (const id of ['security', 'job', 'panel']) assert.ok(HEALTH_IDS.includes(id), `${id} 应进 HEALTH_IDS`)
  assert.equal(item(base, 'security').state, 'ok')
  assert.equal(item(base, 'job').state, 'ok')
  assert.equal(item(base, 'panel').state, 'ok')

  // 2) 非回环 + 无 token → fail；弱 token → fail；强 token → warn（明文）
  const lanNoToken = await make({ cfg: { bindHost: '0.0.0.0' } }).health({ force: true })
  assert.equal(item(lanNoToken, 'security').state, 'fail')
  assert.match(item(lanNoToken, 'security').detail, /apiToken/)
  const lanWeak = await make({ cfg: { bindHost: '0.0.0.0', apiToken: 'abc123' } }).health({ force: true })
  assert.equal(item(lanWeak, 'security').state, 'fail')
  assert.match(item(lanWeak, 'security').detail, /过弱|弱/)
  const lanStrong = await make({ cfg: { bindHost: '0.0.0.0', apiToken: STRONG_TOKEN } }).health({ force: true })
  assert.equal(item(lanStrong, 'security').state, 'warn')
  assert.match(item(lanStrong, 'security').detail, /明文/)

  // 3) Job Object 与面板路由
  const noJob = await make({ job: false }).health({ force: true })
  assert.equal(item(noJob, 'job').state, 'fail')
  const noPanel = await make({ panel: false }).health({ force: true })
  assert.equal(item(noPanel, 'panel').state, 'fail')

  // 4) configDrift 并入 config item 告警
  const drifted = await make({ drift: ['bindHost', 'exePath'] }).health({ force: true })
  assert.equal(item(drifted, 'config').state, 'warn')
  assert.match(item(drifted, 'config').detail, /bindHost/)
  assert.match(item(drifted, 'config').detail, /exePath/)

  // 5) 旧调用方（不传 getPanelMounted/getSecurity/getConfigDrift）不报错，给出 warn 而不是崩
  const legacy = createProbe({
    getConfig: () => ({ schema: 2, bindHost: '127.0.0.1', slots: [] }),
    getBackend: () => null,
    getSupervisor: () => null,
    getModels: async () => ({}),
    getLogFile: () => '',
    detect: async () => ({ available: false }),
    checkPort: async () => true,
    cacheMs: 0,
  })
  const lr = await legacy.health({ force: true })
  assert.ok(lr.items.length >= 10)
  assert.equal(item(lr, 'security').state, 'ok', '回环无 token 时 security 仍是 ok')
  assert.equal(item(lr, 'job').state, 'warn')
  assert.equal(item(lr, 'panel').state, 'warn')
}))

/* --------------------------------------------- DEP-07 配置语义告警（4 条） */

test('DEP-07：显示名与模型不一致 → warning（只提示，不静默改模型）', () => {
  const bad = normalizeConfig({
    slots: [{ id: 'chat', model: 'hy-mt2-flash:1.8b', name: 'Qwen3.5 0.8B (NPU)', llm: true }],
  })
  assert.equal(bad.config.slots[0].model, 'hy-mt2-flash:1.8b', '不得静默改模型')
  assert.ok(bad.warnings.some((w) => /显示名与模型不一致/.test(w)), bad.warnings.join(' | '))
  // 同族（含 qwen ⊂ qwen3 这种前缀）不告警
  const ok = normalizeConfig({ slots: [{ id: 'chat', model: 'qwen3.5:0.8b', name: 'Qwen3.5 0.8B (NPU)' }] })
  assert.equal(ok.warnings.some((w) => /显示名与模型不一致/.test(w)), false, ok.warnings.join(' | '))
})

test('DEP-07：alsoServes 非空但 embed !== true → warning', () => {
  const bad = normalizeConfig({
    slots: [{ id: 'chat', model: 'qwen3.5:0.8b', alsoServes: ['embed-gemma:300m'], embed: false }],
  })
  assert.ok(bad.warnings.some((w) => /alsoServes 需要 embed:true/.test(w)), bad.warnings.join(' | '))
  // 真正的 embedding 槽位（llm:false + embed:true）不告警
  const ok = normalizeConfig({
    slots: [{ id: 'emb', model: 'embed-gemma:300m', llm: false, embed: true, alsoServes: ['embed-gemma:300m'] }],
  })
  assert.equal(ok.warnings.some((w) => /alsoServes 需要 embed:true/.test(w)), false, ok.warnings.join(' | '))
})

test('DEP-07：embedding 模型被当 LLM 槽位 → warning（llm:false 不告警）', () => {
  const bad = normalizeConfig({ slots: [{ id: 'slot3', model: 'embed-gemma:300m', llm: true, embed: false }] })
  assert.ok(bad.warnings.some((w) => /embedding 模型/.test(w)), bad.warnings.join(' | '))
  assert.equal(bad.config.slots[0].model, 'embed-gemma:300m', '不得静默改模型')
  const ok = normalizeConfig({ slots: [{ id: 'emb', model: 'embed-gemma:300m', llm: false, embed: true }] })
  assert.equal(ok.warnings.some((w) => /embedding 模型/.test(w)), false, ok.warnings.join(' | '))
})

test('DEP-07（1.5.0 契约）：旧请求级 hybrid/draftModel 已退役 → warning + 归一化为 OGA 形状且不丢用户原值', () => {
  const legacy = normalizeConfig({
    backendPref: 'flm',
    mode: 'hybrid',
    hybrid: { enabled: true, mode: 'cascade', draftModel: 'qwen3.5:0.8b', verifyModel: 'qwen3.5:0.8b' },
    slots: [{ id: 'mt', model: 'hy-mt2-flash:1.8b', name: 'Hy-MT2 1.8B', enabled: true }],
  })
  assert.ok(legacy.warnings.some((w) => /旧的请求级混合框架已退役/.test(w)), legacy.warnings.join(' | '))
  // 不得把「FLM + 旧 hybrid」伪装成可用的 OGA 混合
  assert.equal(legacy.config.hybrid.mode, 'oga')
  assert.equal(legacy.config.hybrid.enabled, false, '旧请求分流不能被标成 enabled 的 OGA 混合')
  assert.equal(legacy.config.mode, 'auto', 'mode=hybrid 随旧 hybrid 退役回退 auto')
  // 旧配置保留为迁移数据（legacyHybrid），不静默丢用户设置
  assert.equal(legacy.config.legacyHybrid.draftModel, 'qwen3.5:0.8b')

  // 新形状（OGA 单模型混合）不产生「已退役」告警，且按 backendPref 启用
  const oga = normalizeConfig({ backendPref: 'amd-hybrid', hybrid: { mode: 'oga' }, slots: [] })
  assert.equal(oga.warnings.some((w) => /已退役/.test(w)), false, oga.warnings.join(' | '))
  assert.equal(oga.config.hybrid.mode, 'oga')
  assert.equal(oga.config.hybrid.enabled, true)
})

test('DEP-07 综合：真实配置（DEP-07 表）语义问题全部进 warnings', () => {
  const r = normalizeConfig({
    mode: 'hybrid',
    hybrid: { enabled: true, mode: 'route', draftModel: 'qwen3.5:0.8b' },   // 旧请求级 hybrid（已退役）
    slots: [
      { id: 'chat', model: 'hy-mt2-flash:1.8b', name: 'Qwen3.5 0.8B (NPU)', contextWindow: 1024, embed: false, llm: true, enabled: true, alsoServes: ['embed-gemma:300m'] },
      { id: 'mt', model: 'hy-mt2-flash:1.8b', name: 'Hy-MT2 1.8B (NPU)', enabled: false },
      { id: 'slot3', model: 'embed-gemma:300m', llm: true, embed: false, enabled: false },
    ],
  })
  const all = r.warnings.join('\n')
  assert.match(all, /显示名与模型不一致/)
  assert.match(all, /alsoServes 需要 embed:true/)
  assert.match(all, /embedding 模型/)
  // 1.5.0：draftModel 概念随请求级 hybrid 退役，替而要求「旧混合配置已退役」必须被告知
  assert.match(all, /旧的请求级混合框架已退役/)
  assert.equal(r.config.mode, 'auto')
})

/* ------------------------------------------------------- PA-11 startup args */

test('PA-11 argsForSlot(dataRoot) 工厂：按 backend 选模板并替换占位符；文件缺失回 null', () => withTmp((dir) => {
  const root = path.join(dir, 'dataroot')
  fs.mkdirSync(path.join(root, 'frameworks'), { recursive: true })
  fs.writeFileSync(startupArgsFile(root), JSON.stringify({
    flm: { args: ['serve', '{model}', '--port', '{port}', '--ctx-len', '{ctx}', '--quiet'] },
    llamacpp: { args: ['-m', '{model}', '--port', '{port}', '-c', '{ctx}', '--host', '127.0.0.1'] },
  }))
  const argsFor = argsForSlot(root)
  assert.deepEqual(argsFor({ backend: 'flm', model: 'qwen3.5:0.8b', port: 50001, contextWindow: 4096 }),
    ['serve', 'qwen3.5:0.8b', '--port', '50001', '--ctx-len', '4096', '--quiet'])
  /**
   * 1.9.82：llama.cpp 模板后面会自动补 KV 策略默认值（Q8 + FA + prompt cache + 落盘目录），
   * 所以这里只断言模板本身的前缀，再单独校验补进来的项。
   */
  const llama = argsFor({ backend: 'llamacpp-vulkan', model: 'tiny.gguf', port: 50002, contextWindow: 2048 })
  assert.deepEqual(llama.slice(0, 6), ['-m', 'tiny.gguf', '--port', '50002', '-c', '2048'])
  assert.equal(llama[llama.indexOf('-ctk') + 1], 'q8_0', '默认 KV 量化')
  assert.equal(llama[llama.indexOf('-fa') + 1], 'on', '默认开 Flash Attention')
  // 槽位还没有 port 时保留 {port}，交给 supervisor spawn 前再替换（保持现有语义）
  assert.deepEqual(argsFor({ backend: 'flm', model: 'm', contextWindow: 8192 }),
    ['serve', 'm', '--port', '{port}', '--ctx-len', '8192', '--quiet'])
  assert.equal(argsFor(null), null)

  // 启动参数文件不存在 → null（supervisor 回退槽位自带 args）
  const emptyRoot = path.join(dir, 'empty')
  fs.mkdirSync(emptyRoot, { recursive: true })
  assert.equal(argsForSlot(emptyRoot)({ backend: 'flm', model: 'm' }), null)

  // 旧签名向后兼容：argsForSlot(slot, readResult) 仍返回数组
  const loaded = { entries: { flm: { args: ['x', '{model}'] }, llamacpp: { args: ['-m', '{model}'] } } }
  assert.deepEqual(argsForSlot({ model: 'm', port: 1 }, loaded), ['x', 'm'])
}))

test('1.9.79 dismissedHints：去重 + 只收合法 id，防止配置被写脏', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const { config } = normalizeConfig({
    dismissedHints: ['multi-vendor-gpu', 'multi-vendor-gpu', 'bad id!', '', null, 123, 'ok-hint_2']
  })
  assert.deepEqual(config.dismissedHints, ['multi-vendor-gpu', '123', 'ok-hint_2'])
})

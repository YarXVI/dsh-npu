/** 1.9.131：自检去重 —— 安全提示与真正的自动修正分开 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeConfig, publicConfig, configRevision, isLoopbackHost } from '../lib/config.mjs'
import { createProbe } from '../lib/probe.mjs'

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-notices-'))
  return Promise.resolve().then(() => fn(dir)).finally(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
}

function probeFor(dir, cfg, security) {
  return createProbe({
    configFile: () => path.join(dir, 'dsh-npu.json'),
    getConfig: () => cfg,
    getBackend: () => ({ runtimeRoot: path.join(dir, 'runtimes'), listModels: () => [] }),
    getSupervisor: () => ({ frontURL: '', status: () => ({ jobObject: true, jobAssigns: 1 }) }),
    getLogFile: () => '',
    getHybrid: () => null,
    getModels: async () => ({ flm: [], gguf: [] }),
    detect: async () => ({ available: true, npus: [{ name: 'NPU' }], gpus: [{ name: 'GPU', vendor: 'amd' }] }),
    checkPort: async () => true,
    getPanelMounted: () => true,
    getSecurity: () => security,
    getConfigDrift: () => [],
    cacheMs: 0,
  })
}

const LAN_NOAUTH = '局域网访问已开启且「局域网免 Token（仅推理）」已打开：同网段任何设备都能调用模型；控制面仍要求 Token（或本机访问）'
const LAN_EXPOSURE = { exposure: { bindHost: '192.168.1.4', lanOpen: true, lanNoAuth: true, hasToken: false, tokenWeak: false }, jobObject: true }

test('1.9.131 归一化：安全提示只进 securityNotices，不混进真正的自动修正 configWarnings', () => withTmp((dir) => {
  const on = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: true, lanNoAuth: true })
  if (!isLoopbackHost(on.config.bindHost)) {
    assert.ok(on.securityNotices.some((w) => /局域网免 Token（仅推理）/.test(w)))
    assert.equal(on.warnings.some((w) => /局域网免 Token（仅推理）/.test(w)), false)
    assert.equal(on.config.configWarnings.some((w) => /局域网免 Token（仅推理）/.test(w)), false)
    assert.ok(on.config.securityNotices.some((w) => /局域网免 Token（仅推理）/.test(w)))
    const pub = publicConfig(on.config)
    assert.ok(pub.securityNotices.some((w) => /局域网免 Token（仅推理）/.test(w)))
    assert.deepEqual(pub.configWarnings, [])
  } else {
    // 无局域网卡的机器：回退 loopback 是真正的自动修正，而开放风险提示不存在
    assert.ok(on.warnings.some((w) => /没探测到可用 IPv4/.test(w)))
    assert.deepEqual(on.securityNotices, [])
  }

  // 真正的自动修正仍留在 configWarnings，且不会进入 securityNotices
  const corrected = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: false, lanNoAuth: false, frontPort: 70000 })
  assert.ok(corrected.warnings.some((w) => /frontPort 非法/.test(w)))
  assert.ok(corrected.config.configWarnings.some((w) => /frontPort 非法/.test(w)))
  assert.deepEqual(corrected.securityNotices, [])
  assert.deepEqual(corrected.config.securityNotices, [])

  // 两者共存：冲突端口归自动修正，免 Token 归安全提示，互不串门
  const mixed = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: true, lanNoAuth: true, frontPort: 70000 })
  assert.ok(mixed.warnings.some((w) => /frontPort 非法/.test(w)))
  assert.equal(mixed.warnings.some((w) => /免 Token/.test(w)), false)
  if (!isLoopbackHost(mixed.config.bindHost)) {
    assert.ok(mixed.securityNotices.some((w) => /免 Token/.test(w)))
    assert.equal(mixed.config.configWarnings.some((w) => /免 Token/.test(w)), false)
    assert.ok(mixed.config.securityNotices.some((w) => /免 Token/.test(w)))
  }
}))

test('1.9.131 自检去重：免 Token 只在「访问控制」报 1 次，「配置文件」保持 ok', () => withTmp(async (dir) => {
  const base = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: false, lanNoAuth: false }).config
  const cfg = { ...base, bindHost: '192.168.1.4', lanAccess: true, lanNoAuth: true, apiToken: '', configWarnings: [], securityNotices: [LAN_NOAUTH] }
  const h = await probeFor(dir, cfg, LAN_EXPOSURE).health({ force: true })
  const item = (id) => h.items.find((x) => x.id === id)
  assert.equal(item('config').state, 'ok')
  assert.doesNotMatch(item('config').detail, /自动修正/)
  assert.match(item('config').detail, /schema v2/)
  assert.equal(item('security').state, 'warn')
  assert.match(item('security').detail, /局域网免 Token（仅推理）/)
  assert.equal(h.items.filter((x) => ['config', 'security'].includes(x.id) && x.state === 'warn').length, 1, '同一暴露面提示只能计 1 条注意')
  assert.equal(h.items.filter((x) => x.state === 'fail').length, 0)
}))

test('1.9.131 自检分开：真正的自动修正仍只记「配置文件」，弱 token 回环归「访问控制」', () => withTmp(async (dir) => {
  const corrected = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: false, lanNoAuth: false, frontPort: 70000 }).config
  const h1 = await probeFor(dir, corrected, { exposure: { bindHost: '127.0.0.1', lanOpen: false, lanNoAuth: false, hasToken: false, tokenWeak: false }, jobObject: true }).health({ force: true })
  const it = (h, id) => h.items.find((x) => x.id === id)
  assert.equal(it(h1, 'config').state, 'warn')
  assert.match(it(h1, 'config').detail, /1 条自动修正/)
  assert.match(it(h1, 'config').detail, /frontPort 非法/)
  assert.equal(it(h1, 'security').state, 'ok')
  assert.equal(h1.items.filter((x) => ['config', 'security'].includes(x.id) && x.state === 'warn').length, 1)

  const weak = normalizeConfig({ schema: 2, dataRoot: dir, slots: [], lanAccess: false, lanNoAuth: false, apiToken: 'abc' }).config
  assert.ok(weak.securityNotices.some((w) => /apiToken 过弱/.test(w)))
  assert.deepEqual(weak.configWarnings, [])
  const h2 = await probeFor(dir, weak, { exposure: { bindHost: '127.0.0.1', lanOpen: false, lanNoAuth: false, hasToken: true, tokenWeak: true }, jobObject: true }).health({ force: true })
  assert.equal(it(h2, 'config').state, 'ok')
  assert.equal(it(h2, 'security').state, 'warn')
  assert.match(it(h2, 'security').detail, /apiToken 过弱/)
  assert.equal(h2.items.filter((x) => ['config', 'security'].includes(x.id) && x.state === 'warn').length, 1)
}))

test('1.9.131 securityNotices 是派生提示：不参与配置指纹/漂移', () => {
  const cfg = { schema: 2, bindHost: '127.0.0.1', securityNotices: ['提示 A'] }
  assert.equal(configRevision(cfg), configRevision({ ...cfg, securityNotices: [] }))
  assert.equal(configRevision(cfg), configRevision({ ...cfg, configWarnings: ['修正 A'] }))
})

/**
 * 1.9.82：MoE 自动分层（计划函数 + supervisor 注入边界）。
 */
import test from 'node:test'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { planMoeOffload, EXPERT_SHARE } from '../lib/moe-plan.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { LAZY_LOAD_DEFAULTS, normalizeConfig } from '../lib/config.mjs'

test('1.9.82：非 MoE / 元数据不足 / 拿不到显存 → 一律不动', () => {
  assert.equal(planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 0, freeMB: 2000 }).nCpuMoe, 0)
  assert.equal(planMoeOffload({ modelMB: 4000, blockCount: 0, expertCount: 8, freeMB: 2000 }).nCpuMoe, 0)
  assert.equal(planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: null }).nCpuMoe, 0)
  assert.equal(planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: 0 }).nCpuMoe, 0)
})

test('1.9.82：显存充足 → 全部放 GPU（不加任何卸载参数）', () => {
  const p = planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: 13000, totalMB: 16384, contextWindow: 4096 })
  assert.equal(p.nCpuMoe, 0)
  assert.equal(p.cpuMoe, false)
  assert.equal(p.fit, true)
  assert.match(p.reason, /全部放 GPU/)
})

test('1.9.82：显存不足 → 按层比例把前 N 层专家留 CPU', () => {
  const p = planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: 3000, totalMB: 16384, contextWindow: 4096 })
  // budget = 3000 - 1311(8% 余量) - 256(4K ctx) = 1433；need = 4000-1433 = 2567
  // n = ceil(32 * 2567 / (4000*0.85)) = ceil(24.16) = 25
  assert.equal(p.nCpuMoe, 25)
  assert.equal(p.cpuMoe, false)
  assert.equal(p.fit, false)
  assert.match(p.reason, /前 25\/32 层专家留 CPU/)
  assert.match(p.reason, /约省 \d+MB/, '要给出省下的大致显存：' + p.reason)
})

test('1.9.82：连非专家都放不下 → 全部专家留 CPU', () => {
  const p = planMoeOffload({ modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: 800, totalMB: 16384, contextWindow: 4096 })
  assert.equal(p.cpuMoe, true)
  assert.equal(p.nCpuMoe, 0)
  assert.match(p.reason, /--cpu-moe/)
})

test('1.9.82：n-cpu-moe 永远落在 1..blockCount 之间', () => {
  for (const free of [900, 1200, 1600, 2400, 3800]) {
    const p = planMoeOffload({ modelMB: 12000, blockCount: 40, expertCount: 16, freeMB: free, totalMB: 16384, contextWindow: 8192 })
    if (p.nCpuMoe > 0) {
      assert.ok(p.nCpuMoe >= 1 && p.nCpuMoe <= 40, '越界：' + p.nCpuMoe)
    }
  }
})

test('1.9.82：用户显式设了卸载参数时，自动分层不插手', () => {
  const sup = new NpuSupervisor({
    slots: [{ id: 'm', backend: 'llamacpp-cuda', model: 'x', idleSec: 60 }],
    lazyLoad: () => ({ moeAuto: true }),
  })
  const s = sup.slots.get('m')
  for (const args of [
    ['-ngl', 'all', '--n-cpu-moe', '10'],
    ['-ngl', 'all', '-cmoe'],
    ['-ngl', 'all', '-ot', 'exps=CPU'],
  ]) {
    const before = args.slice()
    sup._applyMoeAuto(s, args)
    assert.deepEqual(args, before, '不该改动用户参数：' + args.join(' '))
  }
  // 非 llama.cpp 后端也不插手
  s.backend = 'flm'
  const a2 = ['serve', '{model}']
  sup._applyMoeAuto(s, a2)
  assert.deepEqual(a2, ['serve', '{model}'])
})

test('1.9.82：moeAuto 默认开，可关', () => {
  assert.equal(LAZY_LOAD_DEFAULTS.moeAuto, true)
  assert.equal(normalizeConfig({ schema: 2, dataRoot: 'D:\\d' }).config.lazyLoad.moeAuto, true)
  assert.equal(normalizeConfig({ schema: 2, dataRoot: 'D:\\d', lazyLoad: { moeAuto: false } }).config.lazyLoad.moeAuto, false)
})

test('1.9.101 源码契约：router INI 生成前也做 MoE 自动分层（否则 33GB 模型必 OOM）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /const routerPresetFor = \(backend, slots\) => \{/, '应有 router INI 生成器')
  // 1.9.103：router 模式改为传 stableBudget（预算不随当前占用漂移），否则每来一个
  // 别的模型都会把 n-cpu-moe 重算得更保守 → INI 变 → router 重启 → 在场模型被卸载。
  assert.match(src, /sup\._applyMoeAuto\(slot, args, \{ stableBudget: true \}\)/, 'routerPresetFor 应对每个槽位调用 MoE 分层（且用稳定预算）')
})

test('2026-12-23：真实 GGUF 张量分布（排除 CPU 表 + 不重复扣 reserveMB）精确计算 Qwen4 分层', () => {
  // 模拟 Tesla T10 16GB + Qwen4-35B-A3B（per_layer_token_embd=13428MB 留 CPU）+ 131K ctx + MTP 1229MB
  const p = planMoeOffload({
    modelMB: 34340,
    blockCount: 40,
    expertCount: 256,
    freeMB: 16384 - 1536,
    totalMB: 16384,
    contextWindow: 131072,
    extraMB: 1229,
    marginIncluded: true,
    expertMB: 18600,
    denseMB: 2299,
    cpuOnlyMB: 13428,
  })
  assert.equal(p.cpuMoe, false)
  assert.equal(p.nCpuMoe, 22, '实测 b13361 nc22 留 ~1.5GB 空闲，不再过度保守到 30~32 层')
  assert.match(p.reason, /CPU 表 13428MB 已排除/)
})

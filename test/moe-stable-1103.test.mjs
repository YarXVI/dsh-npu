/**
 * 1.9.103：router 模式的 MoE 预算不能随当前显存占用漂移。
 *
 * 事故现场（2026-12-08 16:00 真机日志）：
 *   15:56 chat 首次加载 → 预算 13867MB → 前 29/40 层专家留 CPU（INI: n-cpu-moe = 29）
 *   16:00 一次 memory embedding → INI 重新生成，此时 chat 已占 11.9GB，free 只剩 2.3GB
 *        → 预算 2355MB → 全部专家留 CPU（INI: --cpu-moe）
 *        → signature 变化 → 「router 模型清单变化，重启以生效」→ **刚加载的 chat 被卸载**
 *
 * 于是每用一个别的模型，正在聊天的 33GB 模型就被卸一次，下次请求又要重读几十秒。
 */
import test from 'node:test'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const MODEL = 'D:\\DSHQK\\SuiXin\\Mods\\GGUF\\Qwen4-35B-A3B-Uncensored-GGUF\\Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf'
const hasModel = fs.existsSync(MODEL)

const mkSup = () => new NpuSupervisor({
  slots: [{ id: 'chat', backend: 'llamacpp-cuda', model: MODEL, contextWindow: 32768, idleSec: 60 }],
  log: () => {},
  lazyLoad: () => ({ moeAuto: true }),
})

/** 设定一个「当前采样值」（5 秒缓存窗口内生效，不会真跑 nvidia-smi） */
function setVram(sup, free, total = 16384) {
  sup._vramSampleValue = { free, total }
  sup._vramAt = Date.now()
}

function moeArgs(sup, slot, opts) {
  const args = ['-ngl', 'all']
  sup._applyMoeAuto(slot, args, opts)
  return args
}

test('1.9.103：stableBudget 下 MoE 结果不随当前占用漂移（否则 INI 一变 router 就重启）', { skip: !hasModel && '本机没有 Qwen4 GGUF，跳过真机用例' }, () => {
  const sup = mkSup()
  const slot = sup.slots.get('chat')
  try {
    // 第一次：显存几乎空（chat 还没加载）
    setVram(sup, 16000)
    const first = moeArgs(sup, slot, { stableBudget: true })
    // 第二次：chat 已占 11.9GB，只剩 2.3GB（这正是真机上触发重启的时刻）
    setVram(sup, 2300)
    const second = moeArgs(sup, slot, { stableBudget: true })
    assert.deepEqual(second, first, 'stableBudget 下两次必须一致：' + first.join(' ') + ' vs ' + second.join(' '))
    assert.ok(first.includes('--n-cpu-moe') || first.includes('--cpu-moe'), '33GB 模型在 16GB 卡上必须分层：' + first.join(' '))
  } finally { sup.dispose() }
})

test('1.9.103：对照——单进程模式仍用实时剩余显存（越准越好）', { skip: !hasModel && '本机没有 Qwen4 GGUF，跳过真机用例' }, () => {
  const sup = mkSup()
  const slot = sup.slots.get('chat')
  try {
    setVram(sup, 16000)
    const first = moeArgs(sup, slot)
    setVram(sup, 2300)
    const second = moeArgs(sup, slot)
    assert.notDeepEqual(second, first, '实时剩余显存变少时，单进程方案应当更保守')
  } finally { sup.dispose() }
})

test('1.9.103：拿不到 total 时 stableBudget 退回实时 free（不编预算）', { skip: !hasModel && '本机没有 Qwen4 GGUF，跳过真机用例' }, () => {
  const sup = mkSup()
  const slot = sup.slots.get('chat')
  try {
    setVram(sup, 2300, 0) // 只拿到 free，没拿到 total
    const a = moeArgs(sup, slot, { stableBudget: true })
    assert.ok(a.length >= 2, '仍应给出一个保守方案：' + a.join(' '))
    assert.ok(a.includes('--cpu-moe') || a.includes('--n-cpu-moe'), 'free 只有 2.3GB 时必然要分层')
  } finally { sup.dispose() }
})

test('1.9.103 源码契约：routerPresetFor 用 stableBudget 调 MoE 分层', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /sup\._applyMoeAuto\(slot, args, \{ stableBudget: true \}\)/,
    'router INI 生成时必须传 stableBudget，否则每来一个别的模型都会重算出更保守的 n-cpu-moe → router 重启')
})

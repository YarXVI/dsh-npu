/**
 * 1.9.135: request phase tracking (prefill vs decode) for the sidebar status.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-stream-engine.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const post = (front, body) => fetch(front + '/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

function mkSup() {
  return new NpuSupervisor({
    exePath: process.execPath,
    frontPort: 0,
    readyTimeoutSec: 20,
    slots: [{
      id: 'chat',
      model: 'qwen3.5:0.8b',
      idleSec: 0,
      args: [fake, '--model', '{model}', '--port', '{port}', '--prefill-ms', '450', '--token-ms', '120', '--tokens', '8'],
    }],
  })
}

test('unit: prefill -> decode -> idle via _activityStart/_sniffActivity', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  const slot = { activity: new Set() }
  assert.equal(sup._phaseOf(slot).phase, null)

  const act = sup._activityStart(slot, true)
  let ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'prefill')
  assert.equal(ph.tps, 0)

  const up = new EventEmitter()
  sup._sniffActivity(up, act)
  // role-only first chunk (llama-server sends it right after prefill) must keep prefill
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { role: 'assistant', content: null }, finish_reason: null }] }) + '\n\n'))
  assert.equal(sup._phaseOf(slot).phase, 'prefill')
  assert.equal(sup._phaseOf(slot).tokens, 0)

  // first content token switches to decode
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: null }] }) + '\n\n'))
  ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'decode')
  assert.equal(ph.tokens, 1)

  // reasoning_content and tool_calls also count as decode tokens
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' }, finish_reason: null }] }) + '\n\n'))
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0 }] }, finish_reason: null }] }) + '\n\n'))
  ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'decode')
  assert.ok(ph.tokens >= 3, 'tokens should accumulate: ' + ph.tokens)
  assert.ok(ph.phaseMs >= 0)

  sup._activityEnd(slot, act)
  assert.equal(sup._phaseOf(slot).phase, null)
})

test('unit: non-stream request stays working (phase unobservable)', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  const slot = { activity: new Set() }
  const act = sup._activityStart(slot, false)
  const ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'working')
  sup._activityEnd(slot, act)
})

test('proxy: streaming request reports prefill, then decode + tps, then clears', async () => {
  const sup = mkSup()
  const front = await sup.start()
  try {
    // warm up the engine (cold start happens on the first request)
    await (await post(front, { model: 'qwen3.5:0.8b', stream: false, messages: [{ role: 'user', content: 'hi' }] })).text()
    await sleep(50)

    // non-stream request: engine is warm, phase is "working" (cannot be observed per token)
    const nonStream = post(front, { model: 'qwen3.5:0.8b', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    await sleep(250)
    let s = sup.status().slots[0]
    assert.equal(s.busy, 1)
    assert.equal(s.phase, 'working', 'non-stream busy should report working')
    await (await nonStream).text()
    await sleep(50)
    s = sup.status().slots[0]
    assert.equal(s.busy, 0)
    assert.equal(s.phase, null)

    // streaming request: start it without awaiting headers (headers flush with the first SSE chunk)
    const streamPromise = post(front, { model: 'qwen3.5:0.8b', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    const waitStart = Date.now()
    while (Date.now() - waitStart < 1500) {
      s = sup.status().slots[0]
      if (s.busy === 1 && s.phase === 'prefill' && s.phaseMs >= 120) break
      await sleep(30)
    }
    assert.equal(s.busy, 1)
    assert.equal(s.phase, 'prefill', 'before first token must be prefill')
    assert.ok(s.phaseMs >= 100, 'prefill elapsed should grow: ' + s.phaseMs)
    assert.equal(s.tps, 0)

    const res = await streamPromise
    assert.equal(res.status, 200)
    const reading = (async () => {
      const reader = res.body.getReader()
      while (!(await reader.read()).done) { /* consume */ }
    })()

    await sleep(420) // tokens flowing now (120ms per token)
    s = sup.status().slots[0]
    assert.equal(s.phase, 'decode', 'after first token must be decode')
    assert.ok(s.tokens >= 1, 'decode tokens should be counted: ' + s.tokens)
    assert.ok(s.tps > 0, 'decode tps should be positive: ' + s.tps)

    await reading
    await sleep(80)
    s = sup.status().slots[0]
    assert.equal(s.busy, 0)
    assert.equal(s.phase, null, 'phase must clear when request finishes')

    // index.js /load exposes the phase fields (source-level contract)
    const fs = await import('node:fs')
    const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.match(indexSrc, /const phase = \(s\.phase === 'prefill' \|\| s\.phase === 'thinking' \|\| s\.phase === 'decode' \|\| s\.phase === 'working'\) \? s\.phase : null/)
    assert.match(indexSrc, /phase: top\.phase, phaseMs: top\.phaseMs, tps: top\.tps, tokens: top\.tokens/)
  } finally { sup.dispose() }
})

test('unit: router on-demand loading -> prefill (fresh timer) -> thinking -> decode', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  const modelStates = new Map([['chat', 'unloaded']])
  sup._routers = new Map([['llamacpp-cuda', { modelStates }]])
  const slot = { activity: new Set(), routerKey: 'llamacpp-cuda', routerModel: 'chat' }

  const act = sup._activityStart(slot, true, { loading: true })
  assert.equal(sup._phaseOf(slot).phase, 'loading')

  act.startedAt = Date.now() - 5000
  assert.ok(sup._phaseOf(slot).phaseMs >= 4900)

  sup._markSlotLoaded(slot)
  assert.equal(modelStates.get('chat'), 'loaded')
  const pf = sup._phaseOf(slot)
  assert.equal(pf.phase, 'prefill')
  assert.ok(pf.phaseMs < 1000, 'prefill timer should reset when loading finishes')

  const up = new EventEmitter()
  sup._sniffActivity(up, act, slot)
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' }, finish_reason: null }] }) + '\n\n'))
  assert.equal(sup._phaseOf(slot).phase, 'thinking')
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: null }] }) + '\n\n'))
  assert.equal(sup._phaseOf(slot).phase, 'decode')
  sup._activityEnd(slot, act)
})

test('unit: safety net exits loading on first SSE chunk even without poll callback', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  sup._routers = new Map()
  const slot = { activity: new Set() }
  const act = sup._activityStart(slot, true, { loading: true })
  assert.equal(sup._phaseOf(slot).phase, 'loading')

  const up = new EventEmitter()
  sup._sniffActivity(up, act, slot)
  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { role: 'assistant', content: null }, finish_reason: null }] }) + '\n\n'))
  assert.equal(sup._phaseOf(slot).phase, 'prefill')
  sup._activityEnd(slot, act)
})

test('unit: prefill -> thinking (reasoning) -> decode (content) transition', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  const slot = { activity: new Set() }
  const act = sup._activityStart(slot, true)
  const up = new EventEmitter()
  sup._sniffActivity(up, act)

  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想' }, finish_reason: null }] }) + '\n\n'))
  let ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'thinking')
  assert.equal(ph.tokens, 1)

  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { reasoning: '一想' }, finish_reason: null }] }) + '\n\n'))
  ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'thinking')
  assert.equal(ph.tokens, 2)

  up.emit('data', Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content: '答' }, finish_reason: null }] }) + '\n\n'))
  ph = sup._phaseOf(slot)
  assert.equal(ph.phase, 'decode')
  assert.equal(ph.tokens, 3)

  sup._activityEnd(slot, act)
  assert.equal(sup._phaseOf(slot).phase, null)
})

test('unit: overlapping requests prioritize decode > thinking > prefill', () => {
  const sup = Object.create(NpuSupervisor.prototype)
  const slot = { activity: new Set() }
  const a1 = sup._activityStart(slot, true)
  const a2 = sup._activityStart(slot, true)
  assert.equal(sup._phaseOf(slot).phase, 'prefill')

  a1.stage = 'thinking'
  a1.firstTokenAt = Date.now() - 200
  a1.tokens = 5
  assert.equal(sup._phaseOf(slot).phase, 'thinking')

  a2.stage = 'decode'
  a2.firstTokenAt = Date.now() - 100
  a2.tokens = 2
  assert.equal(sup._phaseOf(slot).phase, 'decode')

  sup._activityEnd(slot, a2)
  assert.equal(sup._phaseOf(slot).phase, 'thinking')
  sup._activityEnd(slot, a1)
  assert.equal(sup._phaseOf(slot).phase, null)
})

test('client: composer dock registered in conversation.input.dock with fast polling and thinking phase', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(src, /function NpuComposerDock\(props\)/)
  assert.match(src, /name: 'conversation\.input\.dock', id: 'dsh-npu-status', order: 30/)
  assert.match(src, /ctx\.slots\.inject\('conversation\.input\.dock', registerComposerDock\)/)
  assert.match(src, /String\(sel\.provider\) !== localProvider\) return null/)
  assert.match(src, /role === 'chat'/)
  assert.match(src, /if \(state !== 'loading' && state !== 'busy'\) return null/)
  assert.match(src, /data-testid': 'dnp-composer-dock'/)
  assert.match(src, /正在加载 /)
  assert.match(src, /预填充上下文…/)
  assert.match(src, /思考中/)
  assert.match(src, /生成中/)
  assert.match(src, /LOAD_ACTIVE_POLL_MS = 400/)
  assert.match(src, /\.dnp-composer-dock\[data-phase="thinking"\]/)
  assert.match(src, /\.dnp-side-tail\[data-phase="thinking"\]/)
  assert.match(src, /'data-heat': \(busy && !ph\.phase\) \? tone\.key : undefined/)
  assert.match(src, /active \? null : h\('span', \{ className: 'dnp-side-name' \}, name\)/)
})

test('client: sidebar glyph and pill render prefill vs decode distinctly', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(src, /function phaseOf\(src\)/)
  assert.match(src, /function formatDur\(ms\)/)
  assert.match(src, /data-phase'/)
  assert.match(src, /'预填充 ' \+ formatDur\(ph\.ms\)/)
  assert.match(src, /' tok\/s'/)
  assert.match(src, /\.dnp-side-tail\[data-phase="prefill"\]\{color:var\(--dsw-alias-state-warn-primary/)
  assert.match(src, /\.dnp-side-tail\[data-phase="decode"\]\{color:var\(--dsw-alias-state-success-primary/)
  assert.match(src, /dnp-side-dot-rail\[data-phase="prefill"\]/)
})

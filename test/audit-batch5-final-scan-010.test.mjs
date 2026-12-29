import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { presetToArgs, normalizePreset } from '../lib/slot-params.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { readGgufArchitecture, readGgufLimits, readGgufTensorBreakdown } from '../lib/gguf-meta.mjs'
import { bindingLabel } from '../lib/devices.mjs'
import { resolveRoleSlot } from '../lib/agent-tools.mjs'
import { SHORT_OPTION_MAP, buildPresetIni } from '../lib/router-agent.mjs'
import { createAdapter } from '../lib/adapter.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('batch5: framework-update Range 200 resStatus hoisted; sd-install/hub use destZip and skip unsigned mirrors', () => {
  const upd = read('lib/framework-update.mjs')
  assert.match(upd, /let resStatus = 0/)
  assert.match(upd, /if \(resStatus === 200 && start === 0 && buf\.length !== total\)/)
  assert.equal(upd.includes('if (res.status === 200 && start === 0)'), false)

  const sd = read('lib/sd-install.mjs')
  assert.equal(sd.includes('verifyAssetSha256(destFile'), false)
  assert.match(sd, /verifyAssetSha256\(destZip, asset\.sha256, asset\.name\)/)
  assert.match(sd, /isDirectGithubUrl\(url\)/)

  const hub = read('lib/framework-hub.mjs')
  assert.match(hub, /isDirectGithubUrl\(url\)/)

  const strataInst = read('lib/strata-install.mjs')
  assert.match(strataInst, /AbortSignal\.timeout\(timeoutMs\)/)
})

test('batch5: strata startStrataServe invokes onSpawn early and kills on timeout', () => {
  const strata = read('lib/strata.mjs')
  assert.match(strata, /typeof opts\.onSpawn === 'function'/)
  assert.match(strata, /stopStrataServe\(child\)/)

  const svc = read('lib/strata-service.mjs')
  assert.match(svc, /onSpawn: \(child\) => \{[\s\S]*trackChild\(child\)[\s\S]*assignJob\(assignedChildPid\)/)
})

test('batch5: slot-params handles cpu-moe and mmap as valueless boolean flags', () => {
  const args = presetToArgs({ 'cpu-moe': 'true', mmap: 'true' })
  assert.deepEqual(args, ['--cpu-moe', '--mmap'])
  const offArgs = presetToArgs({ 'cpu-moe': 'false', mmap: 'false' })
  assert.deepEqual(offArgs, ['--no-mmap'])

  const norm = normalizePreset({ 'cpu-moe': 'true' })
  assert.equal(norm.preset['cpu-moe'], 'true')
  assert.equal(norm.rejected.includes('cpu-moe'), false)
})

test('batch5: config.mjs rejects UNC paths and persists backendPinned & media cfgScale/negativePrompt', () => {
  const { config, warnings } = normalizeConfig({
    dataRoot: '\\\\attacker\\share\\data',
    strataDataDir: '//attacker/share/strata',
    media: {
      projectsDir: '\\\\attacker\\share\\proj',
      bgmDir: '//attacker/share/bgm',
      image: { cfgScale: 9.5, negativePrompt: 'blurry' },
      video: { cfgScale: 4.5, negativePrompt: 'flicker' },
    },
    workflow: { bgmPath: '\\\\attacker\\share\\bgm.mp3' },
    slots: [{ id: 's1', backend: 'llamacpp-cuda', backendPinned: true, model: 'a.gguf' }],
  })
  assert.equal(config.dataRoot, '')
  assert.equal(config.strataDataDir, '')
  assert.equal(config.media.projectsDir, '')
  assert.equal(config.media.bgmDir, '')
  assert.equal(config.workflow.bgmPath, '')
  assert.ok(warnings.length >= 5)
  assert.equal(config.media.image.cfgScale, 9.5)
  assert.equal(config.media.image.negativePrompt, 'blurry')
  assert.equal(config.media.video.cfgScale, 4.5)
  assert.equal(config.media.video.negativePrompt, 'flicker')
  assert.equal(config.slots[0].backendPinned, true)
})

test('batch5: gguf-meta rejects UNC paths immediately and delegates readGgufArchitecture', () => {
  assert.equal(readGgufArchitecture('\\\\attacker\\share\\m.gguf'), '')
  assert.equal(readGgufArchitecture('//attacker/share/m.gguf'), '')
  assert.equal(readGgufLimits('\\\\attacker\\share\\m.gguf').architecture, '')
  assert.equal(readGgufTensorBreakdown('\\\\attacker\\share\\m.gguf'), null)
  assert.match(read('lib/gguf-meta.mjs'), /const limits = readGgufLimits\(p\)/)
})

test('batch5: devices bindingLabel formats Strata GPU, router-agent maps short flags, agent-tools checks vision isChatCapable', () => {
  assert.equal(bindingLabel('strata', '0'), 'Strata · GPU0')
  assert.equal(bindingLabel('strata-cuda', '0,1'), 'Strata · GPU0 + GPU1')
  assert.equal(bindingLabel('strata', ''), '自动（由驱动决定）')

  for (const [k, v] of [['-ncmoe', 'n-cpu-moe'], ['-cmoe', 'cpu-moe'], ['-ot', 'override-tensor'], ['-cram', 'cache-ram'], ['-ngld', 'n-gpu-layers-draft'], ['-cd', 'ctx-size-draft'], ['-ctkd', 'cache-type-k-draft'], ['-ctvd', 'cache-type-v-draft'], ['-lcs', 'lookup-cache-static'], ['-lcd', 'lookup-cache-dynamic']]) {
    assert.equal(SHORT_OPTION_MAP[k], v, `missing short option ${k}`)
  }

  const res = resolveRoleSlot({
    slots: [{ id: 'emb', backend: 'llamacpp-cuda', role: 'emb', alias: 'emb', enabled: true, llm: false, embed: true, mmproj: 'mm.gguf' }],
  }, { role: 'emb', mode: 'vision' })
  assert.equal(res.ok, false)
})

test('batch5: adapter merges index-less streaming tool_calls with repeated tc.id', async () => {
  const origFetch = globalThis.fetch
  const sse = [
    'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"a":' } }] } }] }),
    'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_1', type: 'function', function: { arguments: '1}' } }] } }] }),
    'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]',
    '',
  ].join('\n\n')
  globalThis.fetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const ad = createAdapter({ baseURL: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }] })
    const calls = []
    for await (const ev of ad.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) {
      if (ev.type === 'tool-call' || (ev.type === 'block-end' && ev.block?.type === 'tool-call')) calls.push(ev)
    }
    const done = calls.find((c) => c.name === 'echo') || calls.find((c) => c.block?.name === 'echo')
    assert.ok(done, 'expected merged tool call')
    const rawArgs = done.arguments != null
      ? done.arguments
      : (done.input != null ? done.input : (done.args != null ? done.args : (done.block?.arguments ?? done.block?.input)))
    assert.deepEqual(typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs, { a: 1 })
  } finally {
    globalThis.fetch = origFetch
  }
})

test('batch5: index.js security & wiring (bootHost loopback peer, slots/evict confirm, normalizePreset, deleteStrataModel, ogaRemove 409)', () => {
  const idx = read('index.js')
  assert.match(idx, /panel API only accepts loopback connections/)
  assert.match(idx, /'slot\/evict',\s*'slots\/evict'/)
  assert.match(idx, /return \{ ok: true, movedTo, removed: hit\.name, path: hit\.path, folder: hit\.path \}/)
  assert.match(idx, /ogaSetup\.state\(\)\.status === 'running'/)
  assert.match(idx, /sup\.frontURLs && sup\.frontURLs\.loopback/)
  assert.match(idx, /rawPreset\['load-mode'\] = 'mmap'/)
})

test('batch5: inference.mjs forwards securityNotices/restartRequired and respects backendPinned', () => {
  const inf = read('lib/inference.mjs')
  assert.match(inf, /securityNotices:\s*saved\.securityNotices \|\| \[\]/)
  assert.match(inf, /restartRequired:\s*!!saved\.restartRequired/)
  assert.match(inf, /raw\.backendPinned === true && known\.has\(raw\.backend\)/)
})

test('batch5: frontend UI fixes & docs hygiene synced into built client.js', () => {
  const constants = read('ui-src/constants.js')
  const app = read('ui-src/app.js')
  const views = read('ui-src/views.js')
  const modals = read('ui-src/modals.js')
  const client = read('client.js')
  const changelog = read('CHANGELOG.md')

  assert.match(constants, /'slot\/evict',\s*'slots\/evict'/)
  assert.match(app, /backends\.strata\.variants\.some/)
  assert.match(app, /ogaOpt\.installed \|\| ogaOpt\.available \|\| ogaOpt\.ready/)
  assert.match(views, /ogaJob\.status === 'running'/)
  assert.match(views, /item\.error \? '检查失败' : '未检查'/)
  assert.match(views, /displayReadyCount > 0/)
  assert.match(modals, /body = renderGroups\(OGA_PARAM_GROUPS\)/)
  assert.match(modals, /\^?\(\?:all\|auto\)\$\/i\.test\(sv\)/)
  assert.equal(modals.includes('--hc-bg-2'), false)
  assert.equal(modals.includes('--hc-surface-2'), false)
  assert.match(client, /'slot\/evict',\s*'slots\/evict'/)
  assert.match(client, /ogaJob\.status === 'running'/)
  assert.equal(client.includes('--hc-bg-2'), false)
  assert.equal(client.includes('--hc-surface-2'), false)
  assert.equal(/DSHQK|Bonsai2/i.test(changelog), false)
})

test('batch6: load-mode translates cleanly to CLI & INI; boot-daemon sync rotation; tts committed guards; slotBackendModal unpin; zero personal hits in shipped files', () => {
  assert.deepEqual(presetToArgs({ 'load-mode': 'mmap' }), ['--mmap'])
  assert.deepEqual(presetToArgs({ 'load-mode': 'mlock' }), ['--mlock'])
  assert.deepEqual(presetToArgs({ 'load-mode': 'mmap+mlock' }), ['--mmap', '--mlock'])
  assert.deepEqual(presetToArgs({ 'load-mode': 'none' }), ['--no-mmap'])
  assert.deepEqual(presetToArgs({ 'load-mode': 'dio' }), ['--direct-io'])
  assert.deepEqual(presetToArgs({ 'load-mode': 'auto' }), [])

  const ini = buildPresetIni([{ id: 'c', alias: 'c', model: 'a.gguf', contextWindow: 4096, enabled: true, preset: { 'load-mode': 'mmap+mlock' } }])
  assert.match(ini.text, /^mmap = true$/m)
  assert.match(ini.text, /^mlock = true$/m)
  assert.equal(ini.text.includes('load-mode ='), false)

  const boot = read('lib/boot-daemon.mjs')
  assert.equal(boot.includes('createWriteStream'), false)
  assert.match(boot, /fs\.copyFileSync\(logFile, logFile \+ '\.1'\)/)

  const tts = read('lib/tts-service.mjs')
  assert.match(tts, /let startCommitted = false/)
  assert.match(tts, /let asrStartCommitted = false/)
  assert.match(tts, /startKey === key && !startCommitted/)
  assert.match(tts, /asrStartKey === key && !asrStartCommitted/)
  assert.match(tts, /if \(runOpts && runOpts\.signal && runOpts\.signal\.aborted\) \{\s*const err = makeError\(499, 'TTS 流式合成已取消'\)/)

  const modals = read('ui-src/modals.js')
  const client = read('client.js')
  assert.ok(modals.includes("跟随当前框架（自动）"))
  assert.ok(client.includes("跟随当前框架（自动）"))

  const pkg = JSON.parse(read('package.json'))
  const personalRe = /DSHQK|SuiXin|Bonsai2|DESKTOP-|C:\\Users\\123/i
  for (const pat of pkg.files || []) {
    if (pat.includes('*')) {
      const dir = path.dirname(pat)
      const ext = path.extname(pat)
      for (const f of fs.readdirSync(path.join(ROOT, dir))) {
        if (!f.endsWith(ext)) continue
        const rel = path.join(dir, f).replace(/\\/g, '/')
        assert.equal(personalRe.test(read(rel)), false, `personal path/host leaked in ${rel}`)
      }
    } else {
      assert.equal(personalRe.test(read(pat)), false, `personal path/host leaked in ${pat}`)
    }
  }
})

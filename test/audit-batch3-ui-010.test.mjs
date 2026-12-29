import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('batch3: no undefined CSS tokens in ui-src or built client.js', () => {
  const bad = ['--hc-danger', '--hc-ink-1', '--dsw-alias-label-invert', '--dsw-alias-label-white']
  const files = [
    'ui-src/styles/app.css',
    'ui-src/modals.js',
    'ui-src/views.js',
    'ui-src/app.js',
    'ui-src/studio.js',
    'ui-src/telemetry.js',
    'ui-src/constants.js',
    'client.js',
  ]
  for (const f of files) {
    const src = read(f)
    for (const tok of bad) {
      assert.equal(src.includes(tok), false, `${f} must not reference undefined token ${tok}`)
    }
  }
})

test('batch3: NUMERIC_PARAM_LIMITS includes sliders and preserves widest range across duplicates', () => {
  const src = read('ui-src/constants.js')
  assert.match(src, /i\.kind !== 'number' && i\.kind !== 'slider'/)
  assert.match(src, /Math\.max\(prev\.max, i\.max\)/)
})

test('batch3: argsModal Banner uses children instead of text prop and modals render inline errors', () => {
  const src = read('ui-src/modals.js')
  assert.equal(src.includes("title: '操作未完成', text: error"), false)
  const banners = src.match(/error \? h\(Banner, \{ tone: 'err', title: '操作未完成' \}, error\) : null/g) || []
  assert.ok(banners.length >= 9, `expected inline error Banner in all write modals, got ${banners.length}`)
  assert.match(src, /physIndex: hit \? String\(hit\.gpu\.index \?\? hit\.index\) : ''/)
  assert.match(src, /addDeviceOptions\.find\(\(d\) => d\.physIndex === prefGpuIdx\)/)
  assert.match(src, /disableMtp: false/)
  assert.match(src, /disableMmproj: false/)
  assert.match(src, /cfgScale: Number\(addDlg\.extraParams\.cfg_scale\)/)
})

test('batch3: navBadge reads s.download state/got/total, tabKey prevents default and focuses, autopilot polls', () => {
  const src = read('ui-src/app.js')
  assert.equal(src.includes('const dl = rt && rt.download'), false)
  assert.match(src, /dl\.state === 'paused'/)
  assert.match(src, /dl\.state === 'running'/)
  assert.match(src, /requestJson\('omni\/prepare-status'\)/)
  assert.match(src, /e\.preventDefault\(\)/)
  assert.match(src, /document\.getElementById\('dnp-tab-' \+ target\.id\)/)
})

test('batch3: TeleChart positions dot with left% and studio.js removes fake 32GB RAM fallback', () => {
  const tel = read('ui-src/telemetry.js')
  assert.match(tel, /const leftPct = Math\.max\(0, Math\.min\(100, \(lastPt\[0\] \/ W\) \* 100\)\)/)
  assert.match(tel, /style: \{ left: leftPct\.toFixed\(2\) \+ '%', top: topPct\.toFixed\(2\) \+ '%' \}/)
  const css = read('ui-src/styles/app.css')
  assert.equal(/\.dnp-chart-dot\{[^}]*right:0/.test(css), false)
  const st = read('ui-src/studio.js')
  assert.equal(st.includes('totalRamMB: 32768'), false)
})

test('batch3: views.js wires ogaSetup job, CPU physical/logical, Strata sizeMB, and GPU dropdown empty options', () => {
  const src = read('ui-src/views.js')
  assert.match(src, /const ogaJob = \(ctx\.s && ctx\.s\.ogaSetup\) \|\| null/)
  assert.match(src, /cpuInfo\.physicalCores \|\| cpuInfo\.physical/)
  assert.match(src, /cpuInfo\.logicalCores \|\| cpuInfo\.logical/)
  assert.match(src, /hubSizeText\(Number\(m\.sizeMB\) \* 1048576\)/)
  assert.match(src, /const gi = g\.index \?\? idx/)
  assert.match(src, /h\('option', \{ value: '' \}, isDual \? '自动（按最大显存卡校准）' : '自动（跟随主卡）'\)/)
  assert.match(src, /h\('option', \{ value: '' \}, isDual \? '自动（双卡优先副卡，单卡避让主模型）' : '自动'\)/)
})

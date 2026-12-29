/**
 * 1.9.133: sidebar NPU status redesign.
 * - left glyph combines model load state (loading/busy/ready/idle) with load intensity
 * - right trailing pill shows the current model + loading fill / busy intensity
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('sidebar trailing slot is registered for the NPU panel id', () => {
  assert.match(clientSrc, /name: 'sidebar\.panellist\.trailing', id: PANEL_ID/, 'trailing slot must bind to PANEL_ID')
  assert.match(clientSrc, /function NpuSidebarTrailing\(props\)/, 'NpuSidebarTrailing missing')
  assert.ok(clientSrc.indexOf('sidebar.panellist.trailing') > 0)
  // 1.9.134: must register through inject (declared later than sidebar.panellist by sidebar);
  // cleanup is chained from the single ctx.effect disposer.
  assert.match(clientSrc, /ctx\.slots\.inject\('sidebar\.panellist\.trailing', registerTrailing\)/)
  assert.match(clientSrc, /const stopTrail = typeof ctx\.slots\.inject === 'function'/)
  assert.match(clientSrc, /try \{ stopTrail\(\) \} finally \{ stopMain\(\) \}/)
})

test('left glyph has unified states + model-aware loading state', () => {
  assert.match(clientSrc, /function glyphStateOf\(load\)/)
  for (const st of ["'loading'", "'busy'", "'ready'", "'idle'", "'unknown'"]) {
    assert.ok(clientSrc.includes(st), 'missing glyph state ' + st)
  }
  assert.match(clientSrc, /function loadStrengthOf\(load, pct\)/)
  assert.match(clientSrc, /className: 'dnp-ring-halo'/)
  assert.match(clientSrc, /className: busy \? 'dnp-ring-core'/)
})

test('trailing pill shows model name, loading fill bar and busy intensity', () => {
  assert.match(clientSrc, /function compactModelLabel\(name\)/)
  assert.match(clientSrc, /function currentModelOf\(load\)/)
  assert.match(clientSrc, /className: 'dnp-side-tail'/)
  assert.match(clientSrc, /className: 'dnp-side-bar is-indeterminate'/)
  assert.match(clientSrc, /data-testid': 'dnp-sidebar-trailing'/)
  assert.match(clientSrc, /data-testid': 'dnp-sidebar-trail-dot'/)
  assert.match(clientSrc, /装填中/)
  assert.match(clientSrc, /未加载/)
})

test('new CSS uses host tokens and respects reduced-motion', () => {
  const start = clientSrc.indexOf('@keyframes dnp-ring-pulse')
  assert.ok(start > 0, 'missing new sidebar CSS block')
  const css = clientSrc.slice(start, start + 4500)
  assert.match(css, /dnp-side-fill/)
  assert.match(css, /prefers-reduced-motion:reduce/)
  assert.match(css, /dnp-side-tail\[data-state="loading"\]/)
  assert.doesNotMatch(css, /!\s*important\s*[;}]/, 'no !important allowed')
})

test('backend /load exposes current model name + load state', () => {
  assert.match(indexSrc, /const currentModel = \(\(\) => \{/)
  assert.match(indexSrc, /loadState: String\(s\.loadState \|\| ''\)/)
  assert.match(indexSrc, /currentModel,/)
  assert.match(indexSrc, /state: top\.state/)
  // prefers busy > loading, chat role breaks ties
  assert.match(indexSrc, /const rank = \{ busy: 4, loading: 3, ready: 2, idle: 1 \}/)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

test('R15-01: ui-src/app.js saveSettings never falls back to full patch when dirty patch is empty', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui-src', 'app.js'), 'utf8')
  const start = src.indexOf('function saveSettings()')
  assert.ok(start >= 0, 'saveSettings should exist')
  const end = src.indexOf('function requestSwitch(', start)
  assert.ok(end > start, 'requestSwitch marker should follow saveSettings')
  const body = src.slice(start, end)

  assert.doesNotMatch(
    body,
    /if\s*\(Object\.keys\(patch\)\.length\s*===\s*0\)\s*patch\s*=\s*full/,
    'must not overwrite full config when dirtyKeys produce an empty patch',
  )
  assert.match(
    body,
    /if\s*\(Object\.keys\(patch\)\.length\s*===\s*0\)\s*\{[\s\S]*?return[\s\S]*?\}/,
    'should clear dirty state and return early when filtered patch is empty',
  )
})

test('R15-02: ui-src/app.js Escape handler dismisses first-run baseWizardModal and initializes slotBackend', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui-src', 'app.js'), 'utf8')
  assert.match(
    src,
    /useState\(\{\s*addSlot:\s*null,\s*args:\s*null,\s*tasks:\s*null,\s*idle:\s*null,\s*rename:\s*null,\s*slotBackend:\s*null,\s*baseWizard:\s*false\s*\}\)/,
    'initial modals state should include slotBackend: null',
  )
  const escStart = src.indexOf("if (e.key === 'Escape')")
  assert.ok(escStart >= 0, 'Escape handler should exist')
  const escEnd = src.indexOf('const tabKey =', escStart)
  assert.ok(escEnd > escStart, 'tabKey marker should follow Escape handler')
  const escBody = src.slice(escStart, escEnd)

  assert.match(escBody, /isTrueFirstRun/, 'Escape handler must check isTrueFirstRun')
  assert.match(escBody, /setBaseWizardDismissed\(true\)/, 'Escape handler must call setBaseWizardDismissed(true)')
})

test('R15-03: ui-src/utils.js copyToClipboard removes fallback textarea in finally', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui-src', 'utils.js'), 'utf8')
  const start = src.indexOf('async function copyToClipboard(')
  assert.ok(start >= 0, 'copyToClipboard should exist')
  const end = src.indexOf('function extractPhysGpus(', start)
  assert.ok(end > start, 'extractPhysGpus marker should follow copyToClipboard')
  const body = src.slice(start, end)

  assert.match(
    body,
    /finally\s*\{[\s\S]*?removeChild\(area\)/,
    'fallback textarea must be removed inside finally block',
  )
})

test('R15-04: ui-src/modals.js fallback omni/recommend fetch includes credentials same-origin', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui-src', 'modals.js'), 'utf8')
  const start = src.indexOf('function AddSlotSpecialOptions(')
  assert.ok(start >= 0, 'AddSlotSpecialOptions should exist')
  const end = src.indexOf('const special =', start)
  assert.ok(end > start, 'end marker should follow AddSlotSpecialOptions')
  const body = src.slice(start, end)

  assert.match(
    body,
    /fetch\(ROUTE\s*\+\s*'\/omni\/recommend',\s*\{[\s\S]*?credentials:\s*'same-origin'/,
    'fallback fetch must include credentials: same-origin',
  )
})

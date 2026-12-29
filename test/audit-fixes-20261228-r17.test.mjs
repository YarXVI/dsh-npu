import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

test('R17-01: scripts/auto-tune-strata.mjs writes npuConfig and strataConfig atomically', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune-strata.mjs'), 'utf8')
  assert.match(
    src,
    /fs\.writeFileSync\(tmpNpu,[\s\S]*?fs\.renameSync\(tmpNpu,\s*opts\.npuConfig\)/,
    'npuConfig must be written via temp file + renameSync',
  )
  assert.match(
    src,
    /fs\.writeFileSync\(tmpStrata,[\s\S]*?fs\.renameSync\(tmpStrata,\s*opts\.strataConfig\)/,
    'strataConfig must be written via temp file + renameSync',
  )
})

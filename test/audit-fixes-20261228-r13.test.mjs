import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { resolveStrataLauncher } from '../lib/strata.mjs'

test('R13-01: resolveStrataLauncher refuses to statSync Windows UNC strataExe paths', () => {
  const origStatSync = fs.statSync
  const seen = []
  fs.statSync = (p, ...args) => {
    seen.push(String(p))
    return origStatSync.call(fs, p, ...args)
  }
  try {
    const res1 = resolveStrataLauncher('\\\\evil-server\\share\\strata.py', {}, {})
    const res2 = resolveStrataLauncher('//evil-server/share/Strata', {}, {})
    assert.equal(res1, null)
    assert.equal(res2, null)
    const statUnc = seen.filter((p) => /^(\\\\|\/\/)/.test(p))
    assert.deepEqual(statUnc, [], `UNC path should not be statSync'd, got: ${statUnc.join(', ')}`)
  } finally {
    fs.statSync = origStatSync
  }
})

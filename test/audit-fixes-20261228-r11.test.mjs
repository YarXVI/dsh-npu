import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { publicConfig, normalizeConfig } from '../lib/config.mjs'
import { createInferenceManager } from '../lib/inference.mjs'

test('R11-01: publicConfig default isFile refuses to statSync Windows UNC paths', () => {
  const origStatSync = fs.statSync
  const seen = []
  fs.statSync = (p, ...args) => {
    seen.push(String(p))
    return origStatSync.call(fs, p, ...args)
  }
  try {
    const cfg = normalizeConfig({
      exePath: '\\\\evil-server\\share\\llama-server.exe',
      flmExe: '//evil-server/share/flm.exe',
    })
    const pub = publicConfig(cfg)
    assert.equal(pub.exeFound, false)
    assert.equal(pub.flmFound, false)
    const statUnc = seen.filter((p) => /^(\\\\|\/\/)/.test(p))
    assert.deepEqual(statUnc, [], `UNC path should not be statSync'd, got: ${statUnc.join(', ')}`)
  } finally {
    fs.statSync = origStatSync
  }
})

test('R11-02: inference snapshot refuses to statSync Windows UNC runtime paths', async () => {
  const origStatSync = fs.statSync
  const seen = []
  fs.statSync = (p, ...args) => {
    seen.push(String(p))
    return origStatSync.call(fs, p, ...args)
  }
  try {
    const cfg = normalizeConfig({
      flmExe: '\\\\evil-server\\share\\flm.exe',
      llamaExe: '//evil-server/share/llama-server.exe',
      strataExe: '\\\\evil-server\\share\\strata.exe',
    })
    const store = {
      get: () => cfg,
      set: (next) => next,
      revision: () => 'rev-1',
    }
    const supervisor = {
      status: () => ({ switching: false, slots: [] }),
    }
    const service = {
      find: () => null,
      catalog: async () => ({ gguf: [] }),
      modsDir: () => '',
    }
    const inf = createInferenceManager({
      store,
      supervisor,
      service,
      ogaInspect: async () => ({ ready: false, installed: false, available: false }),
    })
    const snap = await inf.snapshot()
    const nonHybrid = snap.options.filter((o) => o.id !== 'amd-hybrid')
    for (const opt of nonHybrid) {
      assert.equal(opt.installed, false, `${opt.id} should not report installed for UNC path`)
    }
    const statUnc = seen.filter((p) => /^(\\\\|\/\/)/.test(p))
    assert.deepEqual(statUnc, [], `UNC path should not be statSync'd, got: ${statUnc.join(', ')}`)
  } finally {
    fs.statSync = origStatSync
  }
})

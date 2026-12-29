import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

test('R16-01: scripts/auto-tune.mjs aligns ngram-cache dir between benchCandidate and --apply and writes config atomically', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'auto-tune.mjs'), 'utf8')
  assert.doesNotMatch(
    src,
    /path\.join\(path\.dirname\(opts\.config\),\s*'\.\.',\s*'\.cache',\s*'ngram'\)/,
    'benchCandidate must not diverge from cfg.dataRoot/.cache/ngram',
  )
  assert.match(
    src,
    /opts\.effectiveNgramDir\s*=\s*opts\.ngramDir\s*\|\|\s*path\.join\(cfg\.dataRoot\s*\|\|\s*path\.dirname\(opts\.config\),\s*'\.cache',\s*'ngram'\)/,
    'main should compute single effectiveNgramDir',
  )
  assert.match(
    src,
    /fs\.writeFileSync\(tmpCfg,[\s\S]*?fs\.renameSync\(tmpCfg,\s*opts\.config\)/,
    '--apply must write config via temp file + renameSync',
  )
})

test('R16-02: scripts/deploy.mjs validates --target and --source arguments', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.mjs'), 'utf8')
  assert.match(
    src,
    /if\s*\(!v\s*\|\|\s*v\.startsWith\('--'\)\)\s*throw new Error/,
    'missing or flag-like --target/--source values must throw instead of resolving to cwd',
  )
  assert.match(
    src,
    /else if \(a === '--target'\)\s*\{\s*out\.target = need\(i, '--target'\)/,
    '--target must use need()',
  )
  assert.match(
    src,
    /else if \(a === '--source'\)\s*\{\s*out\.source = need\(i, '--source'\)/,
    '--source must use need()',
  )
})

test('R16-03: scripts/oga-deploy.mjs writes config atomically via temp file + renameSync', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'oga-deploy.mjs'), 'utf8')
  assert.match(
    src,
    /fs\.writeFileSync\(tmp,[\s\S]*?fs\.renameSync\(tmp,\s*args\.config\)/,
    'oga-deploy must write config atomically',
  )
})

test('R16-04: scripts/verify-latest-install.mjs deduplicates flmRelease retry loop', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-latest-install.mjs'), 'utf8')
  const matches = src.match(/await\s+flmRelease\(''\)/g) || []
  assert.equal(matches.length, 1, 'flmRelease should appear in a single retry loop')
})

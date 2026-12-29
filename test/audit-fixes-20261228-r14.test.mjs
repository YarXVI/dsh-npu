import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

test('R14-01: index.js strataRemove guards strataUpdating before variant rmSync and escapes backendToken', () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const start = src.indexOf('strataRemove: async (body) => {')
  assert.ok(start >= 0, 'strataRemove should exist in index.js')
  const end = src.indexOf('ttsRemove: async () => {', start)
  assert.ok(end > start, 'ttsRemove marker should follow strataRemove')
  const body = src.slice(start, end)

  const guardIdx = body.indexOf('if (strataUpdating)')
  const variantIdx = body.indexOf("if (variant && variant !== 'strata'")
  const rmIdx = body.indexOf('fs.rmSync(full, { recursive: true, force: true })')

  assert.ok(guardIdx >= 0, 'strataUpdating guard must exist')
  assert.ok(variantIdx > guardIdx, 'strataUpdating guard must precede variant-removal branch')
  assert.ok(rmIdx > guardIdx, 'strataUpdating guard must precede fs.rmSync')
  assert.match(
    body,
    /backendToken\.replace\(\/\[\.\*\+\?\^\$\{\}\(\)\|\[\\\]\\\\\]\/g,\s*'\\\\\$&'\)/,
    'backendToken must be regex-escaped before building cleanRe',
  )
})

test('R14-02: scripts/download-indextts2-onnx.mjs enforces strict start === expected and resets oversized .part', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'download-indextts2-onnx.mjs'), 'utf8')

  assert.doesNotMatch(
    src,
    /start\s*>=\s*expected/,
    'must not treat oversized .part (start > expected) as complete',
  )
  assert.match(
    src,
    /if\s*\(\s*expected\s*>\s*0\s*&&\s*start\s*===\s*expected\s*\)\s*\{\s*fs\.renameSync\(partPath,\s*outPath\)/,
    'should rename .part only when start === expected',
  )
  assert.match(
    src,
    /if\s*\(\s*expected\s*>\s*0\s*&&\s*start\s*>\s*expected\s*\)\s*\{\s*try\s*\{\s*fs\.unlinkSync\(partPath\)\s*\}\s*catch\s*\{[^}]*\}\s*start\s*=\s*0/,
    'should unlink oversized .part and reset start = 0',
  )
  assert.match(
    src,
    /r\.status\s*===\s*416\s*&&\s*expected\s*>\s*0\s*&&\s*start\s*===\s*expected/,
    '416 shortcut must require start === expected',
  )
})

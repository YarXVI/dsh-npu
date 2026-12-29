import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { detectFfmpeg } from '../lib/media-tools.mjs'

test('R12-01: media-tools detectFfmpeg refuses to statSync Windows UNC ffmpegExe paths', async () => {
  const origStatSync = fs.statSync
  const seen = []
  fs.statSync = (p, ...args) => {
    seen.push(String(p))
    return origStatSync.call(fs, p, ...args)
  }
  try {
    await detectFfmpeg({ media: { ffmpegExe: '\\\\evil-server\\share\\ffmpeg.exe' } })
    await detectFfmpeg({ media: { ffmpegExe: '//evil-server/share/ffmpeg.exe' } })
    const statUnc = seen.filter((p) => /^(\\\\|\/\/)/.test(p))
    assert.deepEqual(statUnc, [], `UNC path should not be statSync'd, got: ${statUnc.join(', ')}`)
  } finally {
    fs.statSync = origStatSync
  }
})

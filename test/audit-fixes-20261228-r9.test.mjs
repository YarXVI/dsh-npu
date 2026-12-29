import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createImageService } from '../lib/image-service.mjs'
import { createVideoService } from '../lib/video-service.mjs'

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('R9-01: image-service resolveConfig 对 UNC img.model 不调用 fs.statSync 探测', () => {
  const tmp = makeTmp('dsh-r9-img-unc-')
  const uncPath = '\\\\192.0.2.1\\share\\evil.safetensors'
  const origStatSync = fs.statSync
  let statCallsWithUnc = 0
  fs.statSync = function patchedStatSync(p, ...rest) {
    if (String(p || '').startsWith('\\\\192.0.2.1')) {
      statCallsWithUnc += 1
      throw new Error('should not stat UNC path')
    }
    return origStatSync.call(this, p, ...rest)
  }
  try {
    const svc = createImageService({
      getConfig: () => ({
        dataRoot: tmp,
        media: { image: { backend: 'auto', model: uncPath } },
      }),
    })
    const st = svc.status()
    assert.equal(statCallsWithUnc, 0, 'image-service resolveConfig 不应探测 UNC 模型路径')
    assert.equal(st.resolvedBackend, 'svg-card')
  } finally {
    fs.statSync = origStatSync
    rmTmp(tmp)
  }
})

test('R9-02: video-service resolveConfig 对 UNC vid.model 不调用 fs.statSync 探测', () => {
  const tmp = makeTmp('dsh-r9-vid-unc-')
  const uncPath = '//192.0.2.1/share/evil.safetensors'
  const origStatSync = fs.statSync
  let statCallsWithUnc = 0
  fs.statSync = function patchedStatSync(p, ...rest) {
    if (String(p || '').startsWith('//192.0.2.1')) {
      statCallsWithUnc += 1
      throw new Error('should not stat UNC path')
    }
    return origStatSync.call(this, p, ...rest)
  }
  try {
    const svc = createVideoService({
      getConfig: () => ({
        dataRoot: tmp,
        media: { video: { backend: 'auto', model: uncPath } },
      }),
    })
    const st = svc.statusSync()
    assert.equal(statCallsWithUnc, 0, 'video-service resolveConfig 不应探测 UNC 模型路径')
    assert.equal(st.resolvedBackend, 'ffmpeg-kenburns')
  } finally {
    fs.statSync = origStatSync
    rmTmp(tmp)
  }
})

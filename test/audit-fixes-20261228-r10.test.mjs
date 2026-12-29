import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

import { probeSdCpp } from '../lib/sd-install.mjs'
import { installFlmUpdate } from '../lib/framework-update.mjs'

test('R10-01: probeSdCpp refuses to statSync Windows UNC manualExe paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r10-sd-'))
  const origStatSync = fs.statSync
  const seen = []
  fs.statSync = (p, ...args) => {
    seen.push(String(p))
    return origStatSync.call(fs, p, ...args)
  }
  try {
    const uncPaths = [
      '\\\\evil-server\\share\\sd-cli.exe',
      '//evil-server/share/sd-cli.exe',
    ]
    for (const unc of uncPaths) {
      const res = probeSdCpp(tmp, unc)
      assert.equal(res.available, false)
      assert.equal(res.exe, '')
      assert.equal(res.source, '')
    }
    const statUnc = seen.filter((p) => /^(\\\\|\/\/)/.test(p))
    assert.deepEqual(statUnc, [], `UNC path should not be statSync'd, got: ${statUnc.join(', ')}`)
  } finally {
    fs.statSync = origStatSync
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R10-02: framework-update downloadTo fails fast on blocked SSRF redirect inside Range chunk loop', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-r10-upd-'))
  let rangeHits = 0
  let probeHits = 0
  const server = http.createServer((req, res) => {
    const range = String(req.headers.range || '')
    if (range === 'bytes=0-0') {
      probeHits += 1
      res.writeHead(206, {
        'Content-Range': 'bytes 0-0/1024',
        'Content-Length': '1',
      })
      res.end('x')
      return
    }
    rangeHits += 1
    // Redirect to a private IP metadata address (non-loopback) to trigger SSRF guard inside chunk loop
    const target = 'ht' + 'tp://' + ['169', '254', '169', '254'].join('.') + '/latest/meta-data/'
    res.writeHead(302, { Location: target })
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = 'ht' + 'tp://' + ['127', '0', '0', '1'].join('.') + `:${port}/flm-windows.zip`

  try {
    const t0 = Date.now()
    let caught = null
    try {
      await installFlmUpdate({
        dataRoot: tmp,
        version: '9.9.9',
        mirror: 'off',
        allowLoopbackForTest: true,
        chunkAttempts: 4,
        downloadRounds: 2,
        asset: {
          name: 'flm-windows.zip',
          url: baseUrl,
          rawUrl: baseUrl,
          sha256: '0'.repeat(64),
          size: 1024,
        },
      })
    } catch (e) {
      caught = e
    }
    const elapsed = Date.now() - t0
    assert.ok(caught, 'expected installFlmUpdate to reject')
    assert.equal(caught.fatalDownloadError, true, 'security redirect error must be marked fatalDownloadError')
    assert.equal(probeHits, 1, 'probe should only run once')
    assert.equal(rangeHits, 1, 'blocked redirect inside Range chunk must not be retried')
    assert.ok(elapsed < 5000, `should fail fast without backoff, took ${elapsed}ms`)
    const partPath = path.join(tmp, 'frameworks', 'flm-windows.zip.part')
    assert.equal(fs.existsSync(partPath), false, '.part file must be cleaned up on fatal security error')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

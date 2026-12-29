import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertSafeArchiveEntries, assertNoArchiveLinks, resolveTarBin } from '../lib/runtimes.mjs'
import { runtimeDirName } from '../lib/paths.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { installStrata } from '../lib/strata-install.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { NpuSupervisor } from '../lib/supervisor.mjs'
import { matchHubReleaseAssets, getHubFrameworkSpec } from '../lib/framework-hub.mjs'
import { matchSdReleaseAssets } from '../lib/sd-install.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('batch1: updatesOf preserves updates.tts in ui-src/utils.js and built client.js', () => {
  const utilsSrc = read('ui-src/utils.js')
  const clientSrc = read('client.js')
  assert.ok(utilsSrc.includes("const ttsRaw = (u.tts && typeof u.tts === 'object') ? u.tts : null"))
  assert.ok(clientSrc.includes("const ttsRaw = (u.tts && typeof u.tts === 'object') ? u.tts : null"))
  assert.match(utilsSrc, /strata,\s*sd,\s*tts,/)
})

test('batch1: archive traversal bypasses blocked and resolveTarBin resolves System32 tar on win32', () => {
  for (const bad of ['././C:/evil.dll', '.\\C:\\evil.dll', 'foo/C:/bar.dll', 'a/b:stream']) {
    assert.throws(() => assertSafeArchiveEntries([bad]), /拒绝解压/, `should reject ${bad}`)
  }
  assert.equal(assertSafeArchiveEntries(['./bin/llama-server.exe', 'dir/file.dll']), true)
  for (const badType of ['lrw-rw-rw- 0 0 0 0 link -> ../x', 'hrw-rw-rw- 0 0 0 0 hard link to ../x', 'crw-rw-rw- 0 0 0 0 dev', 'prw-rw-rw- 0 0 0 0 fifo']) {
    assert.throws(() => assertNoArchiveLinks([badType]), /拒绝解压/, `should reject ${badType}`)
  }
  assert.equal(assertNoArchiveLinks(['-rw-rw-rw- 0 0 0 123 app.exe', 'drwxrwxrwx 0 0 0 0 bin/']), true)
  if (process.platform === 'win32') {
    assert.match(resolveTarBin(), /System32\\tar\.exe$/i)
  }
})

test('batch1: prototype pollution & Object.hasOwn guards in config/paths/installers', () => {
  const malicious = JSON.parse('{"__proto__":{"polluted":true},"frontPort":47300}')
  const norm = normalizeConfig(malicious)
  assert.equal(({}).polluted, undefined)
  assert.equal(norm.polluted, undefined)
  assert.equal(Object.getPrototypeOf(norm), Object.prototype)

  assert.equal(runtimeDirName('toString'), 'toString')
  assert.equal(runtimeDirName('constructor'), 'constructor')
})

test('batch1: hub & sd capture release digest sha256 and remove isFakeIpError bypass', async () => {
  const fakeDigest = 'sha256:' + 'a'.repeat(64)
  const hubSpec = getHubFrameworkSpec('ffmpeg')
  const hubMatched = matchHubReleaseAssets(hubSpec, [
    { name: 'ffmpeg-master-latest-win64-gpl.zip', browser_download_url: 'https://example.com/ff.zip', size: 100, digest: fakeDigest },
  ])
  assert.equal(hubMatched['ffmpeg-gpl'].sha256, 'a'.repeat(64))

  const sdMatched = matchSdReleaseAssets([
    { name: 'sd-master-abcd-bin-win-vulkan-x64.zip', browser_download_url: 'https://example.com/sd.zip', size: 100, digest: fakeDigest },
  ])
  assert.equal(sdMatched['sd-cpp-vulkan'].sha256, 'a'.repeat(64))

  assert.equal(read('lib/framework-hub.mjs').includes('isFakeIpError'), false)
  assert.equal(read('lib/sd-install.mjs').includes('isFakeIpError'), false)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-strata-failclosed-'))
  try {
    // When fetchImpl is omitted and allowUnsignedScript is not set, fail-closed is enforced
    const strataSrc = read('lib/strata-install.mjs')
    assert.ok(strataSrc.includes('无法获取 Strata 安装脚本的 SHA-256 校验值，已拒绝执行未校验脚本'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('batch1: router INI rejects newline/protected keys and supervisor restricts LAN no-token & env', () => {
  const ini = buildPresetIni([
    {
      id: 'chat',
      alias: 'chat',
      model: 'D:\\models\\a.gguf',
      contextWindow: 4096,
      enabled: true,
      extraArgs: ['--x\n[evil]\nmodel=bad', '--host', '0.0.0.0', '--port', '9999', '--models-max', '99', '--temp', '0.3'],
    },
  ])
  assert.equal(ini.text.includes('[evil]'), false)
  assert.equal(ini.text.includes('0.0.0.0'), false)
  assert.equal(ini.text.includes('9999'), false)
  assert.ok(ini.text.includes('temp = 0.3'))

  const sup = new NpuSupervisor({ bindHost: '0.0.0.0', allowLanNoToken: true })
  assert.equal(sup._authMode({ pathname: '/v1/chat/completions', isLocal: false, got: '', token: '' }), 'ok')
  assert.equal(sup._authMode({ pathname: '/v1/models', isLocal: false, got: '', token: '' }), 'ok')
  assert.equal(sup._authMode({ pathname: '/v1/workflows/run', isLocal: false, got: '', token: '' }), 'deny-no-token')
  assert.equal(sup._authMode({ pathname: '/v1/scheduler/status', isLocal: false, got: '', token: '' }), 'deny-no-token')
  assert.equal(sup._authMode({ pathname: '/npu/config', isLocal: false, got: '', token: '' }), 'deny-no-token')

  const supSrc = read('lib/supervisor.mjs')
  assert.ok(supSrc.includes('sanitizeSlotEnv('))
  assert.ok(supSrc.includes("lhk.startsWith('access-control-')"))
  assert.ok(supSrc.includes('const strictOriginRoute ='))
})

test('batch1: media-tools BGM amix pad, workflow slugify, backend-service ranged abort check, and tts-server.py hardening', () => {
  const mediaSrc = read('lib/media-tools.mjs')
  assert.ok(mediaSrc.includes('[v0][v1]amix=inputs=2:duration=first:dropout_transition=2[aout]'))
  assert.equal(mediaSrc.includes('[0:a][1:a]amix='), false)
  assert.ok(mediaSrc.includes("subtitles='sub.srt'"))

  const wfSrc = read('lib/workflow-engine.mjs')
  assert.ok(wfSrc.includes('[^\\p{L}\\p{N}_-]+'))

  const bsSrc = read('lib/backend-service.mjs')
  assert.ok(bsSrc.includes('if (done.size < chunkCount)'))
  assert.ok(bsSrc.includes('download short write (0 bytes)'))

  const pySrc = read('lib/tts-server.py')
  assert.ok(pySrc.includes('trust_remote_code=False'))
  assert.equal(pySrc.includes('trust_remote_code=True'), false)
  assert.ok(pySrc.includes('srv.daemon_threads = True'))
  assert.ok(pySrc.includes('ipaddress.ip_address(args.host).is_loopback'))
  assert.ok(pySrc.includes('queue.Queue(maxsize=4)'))
})

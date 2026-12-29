import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { buildBootEntry, getBootEntry } from '../lib/boot-autostart.mjs'
import { createProbe } from '../lib/probe.mjs'
import { isForbiddenRemoteAddress, assertSafeRemoteUrlResolved, parseIPv6Bytes } from '../lib/mirrors.mjs'
import { isForbiddenCompatAddress } from '../lib/safe-fetch.mjs'
import { withInstallLock, isInstallLocked } from '../lib/install-lock.mjs'

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('batch4a: boot-autostart rejects % in paths and decodes GB18030 Buffer', () => {
  assert.throws(
    () => buildBootEntry({ configFile: 'C:\\Users\\%USERNAME%\\dsh-npu.json', nodePath: 'C:\\node.exe', daemonPath: 'C:\\daemon.mjs' }),
    /%/,
  )
  // GB18030 bytes for "你好" = C4 E3 BA C3
  const gbBuf = Buffer.concat([
    Buffer.from('    DshNpuBoot    REG_SZ    C:\\', 'ascii'),
    Buffer.from([0xc4, 0xe3, 0xba, 0xc3]),
    Buffer.from('\\boot.vbs\r\n', 'ascii'),
  ])
  const entry = getBootEntry({ platform: 'win32', execFileSyncImpl: () => gbBuf })
  assert.equal(entry.installed, true)
  assert.match(entry.regValue, /你好/)
})

test('batch4a: probe rejects UNC dataRoot and gates port check on listening', async () => {
  const probe = createProbe({
    getConfig: () => ({ schema: 2, dataRoot: '\\\\evil\\share', frontPort: 47300 }),
    getSupervisor: () => ({ frontURL: 'http://127.0.0.1:47300/v1', status: () => ({ listening: false }) }),
    detect: async () => ({ available: true, gpus: [], npus: [] }),
    checkPort: async () => true,
  })
  const h = await probe.health({ force: true })
  const dr = h.items.find((x) => x.id === 'dataRoot')
  const pt = h.items.find((x) => x.id === 'port')
  assert.equal(dr.state, 'fail')
  assert.match(dr.detail, /UNC/)
  assert.doesNotMatch(pt.detail, /正在监听/)
})

test('batch4a: canonical IPv6 parser blocks expanded/mapped/6to4/NAT64/ULA/link-local and allows public IPv6', async () => {
  assert.ok(parseIPv6Bytes('2606:4700:4700::1111'))
  assert.equal(isForbiddenRemoteAddress('2606:4700:4700::1111'), false)
  for (const ip of [
    '0:0:0:0:0:0:0:1',
    '0000:0000::0001',
    '0:0:0:0:0:ffff:7f00:1',
    '2002:7f00:0001::1',
    '64:ff9b::1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
  ]) {
    assert.equal(isForbiddenRemoteAddress(ip), true, `expected forbidden: ${ip}`)
  }
  assert.equal(isForbiddenCompatAddress('fd00:0ec2:0:0:0:0:0:254'), true)
  assert.equal(isForbiddenCompatAddress('::ffff:169.254.169.254'), true)
  assert.equal(isForbiddenCompatAddress('192.168.1.10'), false)

  // Callback-style lookup support in assertSafeRemoteUrlResolved
  await assert.rejects(
    () => assertSafeRemoteUrlResolved('https://example.com/a.zip', {
      lookup: (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
    }),
    /内网|回环/,
  )
})

test('batch4a: runtimes removes isLoopbackBase bypass; install-lock normalizes case on win32', async () => {
  const rt = read('lib/runtimes.mjs')
  assert.equal(rt.includes('|| isLoopbackBase(base)'), false)
  const si = read('lib/strata-install.mjs')
  assert.match(si, /const lockTarget = dataRoot \|\|/)

  if (process.platform === 'win32') {
    await withInstallLock('C:\\Tmp\\TestLock', async () => {
      assert.equal(isInstallLocked('c:\\tmp\\testlock'), true)
      await assert.rejects(() => withInstallLock('c:\\tmp\\testlock', async () => {}), /已有安装\/更新正在进行/)
    })
    assert.equal(isInstallLocked('C:\\Tmp\\TestLock'), false)
  }
})

test('batch4a: strata-service closingCount & readyFile cleanup; inference prepare immutable; auto-tune hardening', () => {
  const ss = read('lib/strata-service.mjs')
  assert.match(ss, /let closingCount = 0/)
  assert.match(ss, /fs\.rmSync\(readyFile, \{ force: true \}\)/)
  assert.match(ss, /inflightChildren/)

  const inf = read('lib/inference.mjs')
  assert.equal(inf.includes('service.root = c.dataRoot'), false)
  assert.match(inf, /disableMmproj/)
  assert.match(inf, /disableMtp/)
  assert.match(inf, /tablePlacement/)

  const at = read('scripts/auto-tune.mjs')
  assert.match(at, /totalModelSizeBytes/)
  assert.match(at, /const freshCfg = JSON\.parse/)

  const ats = read('scripts/auto-tune-strata.mjs')
  assert.match(ats, /HIP_VISIBLE_DEVICES/)
  assert.match(ats, /eng\.stats\.length < 3 \|\| !\(score > 0\)/)
  assert.match(ats, /const freshNpu = JSON\.parse/)
})

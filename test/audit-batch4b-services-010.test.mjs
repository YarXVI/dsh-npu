import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { withMirror } from '../lib/framework-update.mjs'
import { createVideoService } from '../lib/video-service.mjs'
import { createWorkflowEngine } from '../lib/workflow-engine.mjs'
import { createMailbox, MAX_BOX_BYTES } from '../lib/mailbox.mjs'

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('batch4b: backend-service flmRunning close, _canRangeAt cleanup, atomic writeMeta, single->multi offset seed', () => {
  const src = read('lib/backend-service.mjs')
  assert.match(src, /child\.on\('close', \(\) => done\(\/flm\\\.exe\/i\.test\(out\)\)\)/)
  assert.match(src, /pending\.then\(\(res\) => \{/)
  assert.match(src, /const metaTmp = metaPath \+ '\.tmp'/)
  assert.match(src, /fs\.renameSync\(metaTmp, metaPath\)/)
  assert.match(src, /offset > 0 && offset < total/)
})

test('batch4b: framework-update withMirror rewrites githubusercontent subdomains and handles Range 200 / rollback cleanup', () => {
  const objUrl = 'https://objects.githubusercontent.com/github-production-release-asset/123/file.zip'
  const mirrored = withMirror(objUrl, 'https://gh-proxy.com')
  assert.equal(mirrored, 'https://gh-proxy.com/' + objUrl)

  const src = read('lib/framework-update.mjs')
  assert.match(src, /resStatus === 200 && start === 0/)
  assert.match(src, /fs\.rmSync\(bad, \{ recursive: true, force: true \}\)/)
})

test('batch4b: image-service and video-service clamp parameters, wait on abort, and cap active video jobs', () => {
  const imgSrc = read('lib/image-service.mjs')
  assert.match(imgSrc, /Math\.max\(1, Math\.min\(100, Math\.round\(Number\(req\.steps\)/)
  assert.match(imgSrc, /child\.once\('close', done\)/)

  const vidSrc = read('lib/video-service.mjs')
  assert.match(vidSrc, /Math\.max\(1, Math\.min\(100, Math\.round\(Number\(req\.steps\)/)
  assert.match(vidSrc, /child\.once\('close', done\)/)

  const vs = createVideoService({ getConfig: () => ({ dataRoot: '' }) })
  const resolvers = []
  for (let i = 0; i < 10; i += 1) {
    vs.createJob({ prompt: 'p' + i }, { wrap: () => new Promise((r) => resolvers.push(r)) })
  }
  assert.throws(() => vs.createJob({ prompt: 'overflow' }), (e) => e && e.status === 429)
  for (const r of resolvers) r({ ok: true })
})

test('batch4b: workflow-engine overwrites tampered proj.dir on load and guards deletedIds in resume', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-wf-dir-'))
  try {
    const wf = createWorkflowEngine({ getConfig: () => ({ dataRoot: dir, workflow: {} }) })
    const pDir = path.join(wf.projectsRoot(), 'proj-1')
    fs.mkdirSync(pDir, { recursive: true })
    fs.writeFileSync(path.join(pDir, 'project.json'), JSON.stringify({
      id: 'proj-1',
      dir: 'C:\\evil\\outside',
      status: 'done',
      shots: [],
    }), 'utf8')
    const got = wf.get('proj-1')
    assert.equal(path.resolve(got.dir), path.resolve(pDir))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const wfSrc = read('lib/workflow-engine.mjs')
  assert.match(wfSrc, /if \(!p \|\| deletedIds\.has\(p\.id\)\)/)
})

test('batch4b: agent-tools-service realpath containment and npu_tts local refAudio validation', () => {
  const src = read('lib/agent-tools-service.mjs')
  assert.match(src, /function resolveWithRealpath\(p\)/)
  assert.match(src, /readAudioFile\(rawRef\)/)
})

test('batch4b: mailbox rejects trailing dot, enforces MAX_BOX_BYTES, unlinks by filename, and filters since by seq', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-mb-'))
  try {
    assert.equal(MAX_BOX_BYTES, 20 * 1024 * 1024)
    const mb = createMailbox({ dataRoot: dir })
    assert.throws(() => mb.post({ box: 'foo.', body: 'hi' }), /收件箱名/)

    const m1 = mb.post({ box: 'test', body: 'one' })
    const m2 = mb.post({ box: 'test', body: 'two' })
    // Consume m1 so its id is no longer present
    const t1 = mb.take({ box: 'test', limit: 1 })
    assert.equal(t1.messages.length, 1)
    assert.equal(t1.messages[0].id, m1.id)
    // Take since consumed m1.id should only return m2 (by seq fallback)
    const t2 = mb.take({ box: 'test', since: m1.id, peek: true })
    assert.equal(t2.messages.length, 1)
    assert.equal(t2.messages[0].id, m2.id)

    // Tampered id inside JSON file must still be unlinked by actual filename without leaving box dir
    const boxPath = path.join(dir, 'mailbox', 'boxes', 'test')
    const fakeFile = path.join(boxPath, '000003-tampered.json')
    fs.writeFileSync(fakeFile, JSON.stringify({ id: '../../../evil', seq: 3, box: 'test', body: 'x', bytes: 1 }))
    mb.take({ box: 'test', since: m2.id })
    assert.equal(fs.existsSync(fakeFile), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('batch4b: mcp-server serializes refreshStatus, waits inFlight on close, returns -32700; oga-server.py guards', () => {
  const mcp = read('mcp-server.mjs')
  assert.match(mcp, /let refreshInflight = null/)
  assert.match(mcp, /Promise\.allSettled\(\[\.\.\.inFlight\]\)\.finally/)
  assert.match(mcp, /respondError\(null, -32700, 'Parse error'\)/)

  const oga = read('lib/oga-server.py')
  assert.match(oga, /self\.is_sse = False/)
  assert.match(oga, /req_path = self\.path\.split\("\?", 1\)\[0\]/)
  assert.match(oga, /lengths\[0\]\.isascii\(\) and lengths\[0\]\.isdigit\(\)/)
})

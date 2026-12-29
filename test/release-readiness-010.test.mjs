import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { PLUGIN_VERSION } from '../lib/plugin-version.mjs'
import { createTtsService, detectTtsRuntime } from '../lib/tts-service.mjs'
import { listRepoFiles, parseModelScopeSearch, parseModelScopeTree, searchModels } from '../lib/model-hub.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')

test('release 0.1.0: SemVer and version sources stay in sync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const constantsSrc = fs.readFileSync(path.join(ROOT, 'ui-src', 'constants.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

  assert.equal(pkg.version, '0.1.0')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(PLUGIN_VERSION, pkg.version)
  assert.match(constantsSrc, /const VERSION = '0\.1\.0'/)
  assert.match(clientSrc, /const VERSION = '0\.1\.0'/)
})

test('release 0.1.0: no hardcoded personal paths in ui-src/constants.js or client.js', () => {
  const constantsSrc = fs.readFileSync(path.join(ROOT, 'ui-src', 'constants.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  for (const [name, src] of [['ui-src/constants.js', constantsSrc], ['client.js', clientSrc]]) {
    assert.equal(/DSHQK|SuiXin/i.test(src), false, `${name} should not contain personal path placeholders`)
  }
})

test('release 0.1.0: UNC guards in tts-service and index.js, plus unified CONFIRM_ROUTES', () => {
  const det = detectTtsRuntime({ runtimeExe: '\\\\127.0.0.1\\share\\tts.exe' }, '')
  assert.equal(det.available, false)

  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  assert.ok(indexSrc.includes('if (!s || /^(?:\\\\\\\\|\\/\\/)/.test(s)) return false'))
  assert.match(indexSrc, /const CONFIRM_ROUTES = \[/)
  assert.match(indexSrc, /confirmRoutes: CONFIRM_ROUTES,/)
  assert.match(indexSrc, /requireConfirm: CONFIRM_ROUTES,/)
})

test('release 0.1.0: tts-service handleTranscription rejects audio over 22 MB with 413', async () => {
  const svc = createTtsService({ getConfig: () => ({ dataRoot: '' }) })
  const oversized = Buffer.alloc(22 * 1024 * 1024 + 1).toString('base64')
  await assert.rejects(
    () => svc.handleTranscription({ audio_base64: oversized }),
    (err) => err && err.status === 413 && /22 MB/.test(err.message),
  )
})

test('release 0.1.0: model-hub throws on ModelScope Success:false, switches PUT->GET on 303, fails fast on non-JSON', async () => {
  assert.throws(
    () => parseModelScopeSearch({ Success: false, Code: 404, Message: 'Repo not found' }),
    /ModelScope 接口返回错误：Repo not found/,
  )
  assert.throws(
    () => parseModelScopeTree({ Success: false, Message: 'Rate limited' }),
    /ModelScope 接口返回错误：Rate limited/,
  )

  const parsed = parseModelScopeSearch({
    Data: { Model: { Models: [{ Path: 'acme', Name: 'demo-gguf', LastUpdatedTime: 'not-a-number' }] } },
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].id, 'acme/demo-gguf')

  let errCalls = 0
  await assert.rejects(
    () => listRepoFiles('acme/demo-gguf', {
      mirror: 'modelscope',
      endpoint: 'https://modelscope.cn',
      lookup: async () => [{ address: '1.1.1.1', family: 4 }],
      retryBaseMs: 0,
      retries: 2,
      fetchImpl: async () => {
        errCalls += 1
        return new Response(JSON.stringify({ Success: false, Message: 'Repo not found' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    }),
    /ModelScope 接口返回错误：Repo not found/,
  )
  assert.equal(errCalls, 1, 'ModelScope business errors must not be retried')

  let htmlCalls = 0
  await assert.rejects(
    () => listRepoFiles('acme/demo-gguf', {
      mirror: 'hf-mirror',
      endpoint: 'https://hf-mirror.com',
      lookup: async () => [{ address: '1.1.1.1', family: 4 }],
      retryBaseMs: 0,
      retries: 2,
      fetchImpl: async () => {
        htmlCalls += 1
        return new Response('<html>blocked</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      },
    }),
    /返回的不是 JSON/,
  )
  assert.equal(htmlCalls, 1, 'non-JSON proxy responses must not be retried')

  const seen = []
  const res = await searchModels('qwen', {
    mirror: 'modelscope',
    endpoint: 'https://modelscope.cn',
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    retries: 0,
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, body: init.body, ct: init.headers && init.headers['content-type'] })
      if (seen.length === 1) {
        return new Response(null, {
          status: 303,
          headers: { location: 'https://modelscope.cn/api/v1/dolphin/models/redirected' },
        })
      }
      return new Response(JSON.stringify({
        Success: true,
        Data: { Model: { Models: [{ Path: 'Qwen', Name: 'Qwen3-GGUF', Downloads: 42 }] } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(seen.length, 2)
  assert.equal(seen[0].method, 'PUT')
  assert.ok(seen[0].body)
  assert.equal(seen[1].method, 'GET')
  assert.equal(seen[1].body, undefined)
  assert.equal(seen[1].ct, undefined)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].id, 'Qwen/Qwen3-GGUF')
})

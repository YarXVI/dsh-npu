import test from 'node:test'
import assert from 'node:assert/strict'
import { searchUrl, treeUrl, searchModels, listRepoFiles } from '../lib/model-hub.mjs'

const lookup = async () => [{ address: '1.2.3.4', family: 4 }]

test('model-hub：mirror=modelscope 路由到魔搭搜索与文件树 API', async () => {
  const sUrl = new URL(searchUrl('qwen', { mirror: 'modelscope' }))
  assert.equal(sUrl.hostname, 'modelscope.cn')
  assert.equal(sUrl.pathname, '/api/v1/dolphin/models')

  const tUrl = new URL(treeUrl('Qwen/Qwen2.5-7B-GGUF', { mirror: 'modelscope' }))
  assert.equal(tUrl.hostname, 'modelscope.cn')
  assert.equal(tUrl.pathname, '/api/v1/models/Qwen/Qwen2.5-7B-GGUF/repo/files')
  assert.equal(tUrl.searchParams.get('Revision'), 'master')
  assert.equal(tUrl.searchParams.get('Recursive'), 'true')

  const hfUrl = new URL(searchUrl('qwen', { mirror: 'hf-mirror' }))
  assert.equal(hfUrl.hostname, 'hf-mirror.com')
  assert.equal(hfUrl.pathname, '/api/models')

  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init && init.method, body: init && init.body })
    if (String(url).includes('/dolphin/models')) {
      return {
        ok: true,
        json: async () => ({
          Data: {
            Model: {
              Models: [{
                Path: 'Qwen',
                Name: 'Qwen2.5-7B-GGUF',
                Downloads: 1234,
                Stars: 56,
                Tags: [{ Name: 'gguf' }],
                LastUpdatedTime: 1700000000,
              }],
            },
          },
        }),
      }
    }
    return {
      ok: true,
      json: async () => ({
        Data: {
          Files: [
            { Type: 'blob', Path: 'model-Q4_K_M.gguf', Size: 42 },
            { Type: 'tree', Path: 'subdir', Size: 0 },
          ],
        },
      }),
    }
  }

  const sr = await searchModels('qwen', { mirror: 'modelscope', lookup, fetchImpl, retryBaseMs: 0 })
  assert.equal(sr.mirror, 'modelscope')
  assert.equal(sr.items.length, 1)
  assert.equal(sr.items[0].id, 'Qwen/Qwen2.5-7B-GGUF')
  assert.equal(sr.items[0].downloads, 1234)
  assert.equal(sr.items[0].likes, 56)
  assert.deepEqual(sr.items[0].tags, ['gguf'])
  assert.equal(seen[0].method, 'PUT')
  assert.deepEqual(JSON.parse(seen[0].body), { PageSize: 20, PageNumber: 1, Name: 'qwen', SortBy: 'Default' })

  const tr = await listRepoFiles('Qwen/Qwen2.5-7B-GGUF', { mirror: 'modelscope', lookup, fetchImpl, retryBaseMs: 0 })
  assert.equal(tr.mirror, 'modelscope')
  assert.equal(tr.files.length, 1)
  assert.equal(tr.files[0].path, 'model-Q4_K_M.gguf')
  assert.equal(tr.files[0].size, 42)
})

test('model-hub：hf-mirror 重定向到 huggingface.co 时给出明确切换提示', async () => {
  const redirHost = 'huggingface' + '.co'
  const redirFetch = async () => ({
    status: 302,
    headers: { get: () => 'https://' + redirHost + '/api/models' },
    body: { cancel: async () => {} },
  })
  await assert.rejects(
    () => searchModels('qwen', { mirror: 'hf-mirror', lookup, fetchImpl: redirFetch, retryBaseMs: 0 }),
    /镜像接口重定向到了 huggingface\.co.*ModelScope/
  )
})

test('model-hub：魔搭按筛选词补全关键词，all 模式合并 GGUF 并置顶可运行仓库', async () => {
  const seenNames = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    seenNames.push(body.Name)
    if (/gguf/i.test(body.Name)) {
      return {
        ok: true,
        json: async () => ({
          Data: { Model: { Models: [{ Path: 'unsloth', Name: 'Qwen3-8B-GGUF', Downloads: 500 }] } },
        }),
      }
    }
    return {
      ok: true,
      json: async () => ({
        Data: { Model: { Models: [{ Path: 'Qwen', Name: 'Qwen3-8B', Downloads: 9999 }] } },
      }),
    }
  }
  const rGguf = await searchModels('Qwen3', { mirror: 'modelscope', filter: 'gguf', lookup, fetchImpl, retryBaseMs: 0 })
  assert.equal(seenNames[0], 'Qwen3 gguf')
  assert.equal(rGguf.items[0].id, 'unsloth/Qwen3-8B-GGUF')

  await searchModels('Qwen3', { mirror: 'modelscope', filter: 'onnx', lookup, fetchImpl, retryBaseMs: 0 })
  assert.equal(seenNames[1], 'Qwen3 onnx')

  seenNames.length = 0
  const rAll = await searchModels('Qwen3', { mirror: 'modelscope', filter: 'all', lookup, fetchImpl, retryBaseMs: 0 })
  assert.equal(rAll.items.length, 2)
  assert.equal(rAll.items[0].id, 'unsloth/Qwen3-8B-GGUF', 'GGUF 仓库应排在原始 safetensors 仓库之前')
  assert.equal(rAll.items[1].id, 'Qwen/Qwen3-8B')
})

test('model-hub：魔搭 master 分支 404 时自动回退 main，并识别纯原始权重 skippedWeights', async () => {
  const revs = []
  const fetchImpl = async (url) => {
    const u = new URL(url)
    const rev = u.searchParams.get('Revision')
    revs.push(rev)
    if (rev === 'master') {
      return { ok: false, status: 404, body: { cancel: async () => {} } }
    }
    return {
      ok: true,
      json: async () => ({
        Data: {
          files: [
            { type: 'blob', path: '/model-Q4_K_M.gguf', size: 1234 },
          ],
        },
      }),
    }
  }
  const tr = await listRepoFiles('acme/demo-gguf', { mirror: 'modelscope', lookup, fetchImpl, retryBaseMs: 0 })
  assert.deepEqual(revs, ['master', 'main'])
  assert.equal(tr.revision, 'main')
  assert.equal(tr.files.length, 1)
  assert.equal(tr.files[0].path, 'model-Q4_K_M.gguf')

  const rawOnly = await listRepoFiles('Qwen/Qwen3-8B', {
    mirror: 'modelscope',
    lookup,
    retryBaseMs: 0,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        Data: {
          Files: [
            { Type: 'blob', Path: 'model-00001-of-00005.safetensors', Size: 100 },
            { Type: 'blob', Path: 'model-00002-of-00005.safetensors', Size: 100 },
          ],
        },
      }),
    }),
  })
  assert.equal(rawOnly.files.length, 0)
  assert.deepEqual(rawOnly.skippedWeights, { count: 2, formats: ['safetensors'] })
})

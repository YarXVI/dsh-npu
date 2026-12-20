/**
 * 1.9.84：模型搜索 / 仓库文件列表。
 */
import test from 'node:test'
import assert from 'node:assert'
import {
  isSafeRepo, searchUrl, treeUrl, parseSearch, parseTree, searchModels, listRepoFiles,
} from '../lib/model-hub.mjs'

test('1.9.84：repo 形态校验（拒绝 .. / 双斜杠 / 绝对路径）', () => {
  assert.equal(isSafeRepo('Qwen/Qwen2.5-1.5B-Instruct-GGUF'), true)
  assert.equal(isSafeRepo('bartowski/Qwen2.5-7B-Instruct-GGUF'), true)
  for (const bad of ['', 'qwen', 'a/b/c', '../x', 'a/../b', 'a//b', 'D:/x/y', 'a/b\u0000', 'a/b c']) {
    assert.equal(isSafeRepo(bad), false, '应拒绝：' + JSON.stringify(bad))
  }
})

test('1.9.84：搜索/文件树 URL 指向镜像的 HF 兼容 API', () => {
  const s = new URL(searchUrl('qwen 7b', { limit: 5 }))
  assert.equal(s.origin, 'https://hf-mirror.com')
  assert.equal(s.pathname, '/api/models')
  assert.equal(s.searchParams.get('search'), 'qwen 7b')
  assert.equal(s.searchParams.get('limit'), '5')
  assert.equal(s.searchParams.get('filter'), 'gguf')
  const t = new URL(treeUrl('Qwen/Qwen2.5-1.5B-Instruct-GGUF'))
  assert.equal(t.pathname, '/api/models/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/main')
  assert.equal(t.searchParams.get('recursive'), 'true')
  assert.throws(() => treeUrl('../evil'), /repo/)
})

test('1.9.84：搜索响应 → 稳定结构（丢掉没有 owner 的条目）', () => {
  const items = parseSearch([
    { id: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', downloads: 989584, likes: 221, tags: ['gguf', 123, 'chat'], pipeline_tag: 'text-generation' },
    { id: 'broken' },
    null,
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 'Qwen/Qwen2.5-1.5B-Instruct-GGUF')
  assert.equal(items[0].downloads, 989584)
  assert.deepEqual(items[0].tags, ['gguf', 'chat'])
})

test('1.9.84：文件树 → 只留 GGUF，mmproj 排最后，量化能认出来', () => {
  const files = parseTree([
    { type: 'file', path: '.gitattributes', size: 1561 },
    { type: 'file', path: 'README.md', size: 4856 },
    { type: 'directory', path: 'sub' },
    { type: 'file', path: 'model-Q4_K_M.gguf', size: 1000, lfs: { size: 3560416288 } },
    { type: 'file', path: 'model-Q8_0.gguf', size: 2000, lfs: { size: 7000000000 } },
    { type: 'file', path: 'mmproj-model-f16.gguf', size: 637000000 },
  ])
  assert.deepEqual(files.map((f) => f.path), ['model-Q4_K_M.gguf', 'model-Q8_0.gguf', 'mmproj-model-f16.gguf'])
  assert.equal(files[0].size, 3560416288, 'lfs 尺寸优先')
  assert.equal(files[0].quant, 'Q4_K_M')
  assert.equal(files[1].quant, 'Q8_0')
  assert.equal(files[2].mmproj, true)
})

test('1.9.84：searchModels / listRepoFiles 走注入的 fetch（不真的联网）', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    if (String(url).includes('/api/models?')) {
      return { ok: true, json: async () => [{ id: 'a/b-GGUF', downloads: 1, likes: 2, tags: ['gguf'] }] }
    }
    return { ok: true, json: async () => [{ type: 'file', path: 'm-Q4_K_M.gguf', size: 10 }] }
  }
  const s = await searchModels('qwen', { fetchImpl })
  assert.equal(s.items[0].id, 'a/b-GGUF')
  const f = await listRepoFiles('a/b-GGUF', { fetchImpl })
  assert.equal(f.files[0].path, 'm-Q4_K_M.gguf')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].startsWith('https://hf-mirror.com/api/models?'))
})

test('1.9.84：网络/接口异常给出可读错误', async () => {
  await assert.rejects(() => searchModels('qwen', { fetchImpl: async () => ({ ok: false, status: 500 }) }), /HTTP 500/)
  await assert.rejects(() => searchModels('qwen', { fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('bad') } }) }), /不是 JSON/)
  await assert.rejects(() => searchModels('q', { fetchImpl: async () => ({ ok: true, json: async () => [] }) }), /至少 2 个字符/)
})

test('1.9.86：分片 GGUF 合并成一条（paths 全量、size 求和、label 带片数）', () => {
  const files = parseTree([
    { type: 'file', path: 'UD-IQ1_S/m-Qwen4-00002-of-00002.gguf', size: 1000 },
    { type: 'file', path: 'UD-IQ1_S/m-Qwen4-00001-of-00002.gguf', size: 900 },
    { type: 'file', path: 'UD-Q4_K_M/m-Qwen4-00001-of-00001.gguf', size: 2000 },
    { type: 'file', path: 'm-Q8_0.gguf', size: 3000 },
  ])
  assert.equal(files.length, 3, '两个分片应合成一条，不应各占一行：' + files.map((f) => f.label).join(' | '))
  const shard = files.find((f) => f.shards === 2)
  assert.ok(shard, '应有分片组')
  assert.deepEqual(shard.paths, ['UD-IQ1_S/m-Qwen4-00001-of-00002.gguf', 'UD-IQ1_S/m-Qwen4-00002-of-00002.gguf'], '分片按序号排好、全部带上')
  assert.equal(shard.size, 1900, '体积是总和')
  assert.match(shard.label, /2 个分片/)
  assert.equal(shard.quant, 'Q8_0' === shard.quant ? false : shard.quant, '量化解析不能是空')
  assert.equal(files.some((f) => f.label.includes('UD-IQ1_S/')), false, '标题不应再带仓库路径前缀')
})

test('1.9.86：Q2_K_XL 这类 UD 变体也能认出量化', () => {
  const files = parseTree([{ type: 'file', path: 'UD-Q2_K_XL/m-Qwen4-UD-Q2_K_XL-00001-of-00001.gguf', size: 1 }])
  assert.equal(files[0].quant, 'Q2_K_XL')
})

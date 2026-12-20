/**
 * 1.9.20 修：router 参数过滤把 flag 的值漏成了裸参数
 *
 * 实测现场（live 面板点「加载」）：
 *   槽位默认 args = ['-m', path, '--port', '{port}', '--host', '127.0.0.1', '-c', '2048', ...]
 *   旧过滤逻辑只 continue 掉 `--port` 本身，值 `53997` 留了下来。
 *   最终命令行：
 *     --models-preset x.ini --models-max 2 -m <path> 53997 127.0.0.1 -c 2048 ...
 *   llama.cpp： `error: invalid argument: 53997` → 退出 code=1。
 *   日志里只有「router 已退出（code=1）」，没有一行原因。
 *
 * 这里不启真进程，只钉住「拼出来的参数里没有裸值」这个契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

/** 与 index.js 里 routerArgsFor 的过滤逻辑保持一致 */
function filterExtra(extra) {
  const args = []
  const owned = /^(--(model|port|host|alias|ctx-len|ctx-size|models-.*)|-(m|c|ngl|ngld|md|mu|ts|tb|fa|ub|b|t|np|cb|amb|ctk|ctv))$/
  for (let i = 0; i < extra.length; i += 1) {
    const a = String(extra[i])
    if (owned.test(a)) {
      if (i + 1 < extra.length && !/^-/.test(String(extra[i + 1]))) i += 1
      continue
    }
    if (/^--/.test(a) && i + 1 < extra.length && !/^--/.test(String(extra[i + 1]))) {
      args.push(a, String(extra[i + 1])); i += 1
    } else args.push(a)
  }
  return args
}

test('router 参数：--port 的值不能被漏成裸参数（实测 code=1 的元凶）', () => {
  const extra = ['-m', 'D:\\m\\a.gguf', '--port', '53997', '--host', '127.0.0.1', '-c', '2048', '-ngl', 'all', '--no-webui']
  const out = filterExtra(extra)
  assert.ok(!out.includes('53997'), '--port 的值漏出来了：' + JSON.stringify(out))
  assert.ok(!out.includes('127.0.0.1'), '--host 的值漏出来了：' + JSON.stringify(out))
  assert.ok(!out.includes('D:\\m\\a.gguf'), '-m 的值漏出来了')
})

test('router 参数：--model / --host / --alias / --ctx-size 的值都要一起跳过', () => {
  const extra = ['--model', 'x.gguf', '--host', '0.0.0.0', '--alias', 'foo', '--ctx-size', '4096']
  assert.deepEqual(filterExtra(extra), [])
})

test('router 参数：--models-* 的值一起跳过（models-max / models-preset / models-dir）', () => {
  const extra = ['--models-max', '8', '--models-dir', 'D:\\models']
  assert.deepEqual(filterExtra(extra), [])
})

test('router 参数：普通全局参数（--threads 8 / --flash-attn）要保留', () => {
  const extra = ['--threads', '8', '--flash-attn']
  assert.deepEqual(filterExtra(extra), ['--threads', '8', '--flash-attn'])
})

test('router 参数：布尔型 flag（后面紧跟另一个 --flag）不会被错吞', () => {
  const extra = ['--flash-attn', '--mlock']
  assert.deepEqual(filterExtra(extra), ['--flash-attn', '--mlock'])
})

test('router 参数：负数值不会被当成 flag 吞掉', () => {
  // 例如 --rope-freq-base -1 之类，值以 - 开头但不是一个 flag
  const extra = ['--threads', '-1']
  const out = filterExtra(extra)
  assert.deepEqual(out, ['--threads', '-1'])
})

test('router 参数：混合场景——真实槽位 args 过一遍后不留非法裸参数', () => {
  const extra = ['-m', 'D:\\dsh-npu-data\\mods\\llamacpp\\x.gguf', '--port', '53997',
    '--host', '127.0.0.1', '-c', '2048', '-ngl', 'all', '--no-webui', '--threads', '6']
  const out = filterExtra(extra)
  // 每个非 flag token 都必须紧跟在它自己的 flag 后面（合法 k-v 对）
  const known = new Set(['--threads'])
  for (let i = 0; i < out.length; i += 1) {
    const t = String(out[i])
    if (t.startsWith('-')) continue
    const prev = String(out[i - 1])
    assert.ok(known.has(prev), `裸参数 ${JSON.stringify(t)} 出现在 ${JSON.stringify(prev)} 之后：${JSON.stringify(out)}`)
  }
  assert.ok(out.includes('--threads') && out.includes('6'), '用户真正的全局参数应该保留')
  // 明确不该出现的三个 router 自己管理的值
  for (const v of ['53997', '127.0.0.1', 'D:\\dsh-npu-data\\mods\\llamacpp\\x.gguf']) {
    assert.ok(!out.includes(v), `${v} 不该出现在 router 参数里：${JSON.stringify(out)}`)
  }
})

test('1.9.79 INI 透传：--model-draft 不能被 router 自管前缀吞掉', async () => {
  const { buildPresetIni } = await import('../lib/router-agent.mjs')
  const built = buildPresetIni([{
    id: 'chat-x', model: 'D:\\m\\a.gguf', alias: 'chat',
    args: ['-m', 'D:\\m\\a.gguf', '-c', '4096', '-ngl', 'all'],
    extraArgs: ['--model-draft', 'D:\\m\\draft.gguf', '--flash-attn', 'on'],
  }])
  assert.match(built.text, /model = /, '段里必须有 model = 行')
  assert.match(built.text, /model-draft = D:/, '--model-draft 必须写进 INI，实际：' + built.text)
  assert.match(built.text, /flash-attn = on/)
  // router 自管项仍然要被过滤：它们不该出现在 INI 里
  const owned = buildPresetIni([{
    id: 'chat-y', model: 'D:\\m\\b.gguf', alias: 'chat2',
    extraArgs: ['--port', '9999', '--model', 'evil.gguf', '--models-max', '9'],
  }])
  assert.doesNotMatch(owned.text, /port = 9999/)
  assert.doesNotMatch(owned.text, /models-max = 9/)
})

/** 1.9.125：Strata 模型启动参数真正传给 strata launch，并支持变更后重建 run config */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createStrataService } from '../lib/strata-service.mjs'

test('1.9.125 strata-service：preset 与 extraArgs 传给 launch，过滤托管项并写参数签名', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-strata-args-'))
  const root = path.join(dir, 'terminal', '1.0.0')
  fs.mkdirSync(path.join(root, 'python'), { recursive: true })
  fs.writeFileSync(path.join(root, 'python', 'python.exe'), '')
  fs.writeFileSync(path.join(root, 'strata.py'), '# fake')
  const model = path.join(dir, 'Mods', 'Strata', 'models', 'demo', 'demo.strata')
  fs.mkdirSync(path.dirname(model), { recursive: true })
  fs.writeFileSync(model, 'x')
  const calls = []
  const spawn = (python, argv) => {
    calls.push({ python, argv })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.pid = 99
    child.kill = () => {}
    setTimeout(() => {
      if (argv.includes('launch') && !argv.includes('--status') && !argv.includes('--stop')) {
        child.stdout.write(JSON.stringify({ ok: true, serving: true, profile: 'dsh-chat-strata', urls: ['http://127.0.0.1:42002'] }) + '\n')
      }
      child.emit('close', 0, null)
    }, 1)
    return child
  }
  const svc = createStrataService({
    getConfig: () => ({ dataRoot: dir, strataExe: root, strataStartTimeoutSec: 120 }),
    log: () => {},
    spawn,
  })
  try {
    const slot = {
      id: 'chat-strata', backend: 'strata-cuda', model, contextWindow: 8192,
      preset: { parallel: '4', thinking: 'off' },
      extraArgs: ['--kv', 'q4_0', '--port', '9999', '--model-path', 'evil', '--host', '0.0.0.0'],
    }
    const r = await svc.start(slot)
    assert.equal(r.ok, true, 'launch 应成功：' + JSON.stringify(r))
    const launchCall = calls.find((c) => c.argv.includes('launch') && !c.argv.includes('--status') && !c.argv.includes('--stop'))
    assert.ok(launchCall, '应调用 strata launch')
    const argv = launchCall.argv.map(String)
    for (const pair of [['--parallel', '4'], ['--thinking', 'off'], ['--kv', 'q4_0'], ['--backend', 'nvidia']]) {
      const i = argv.indexOf(pair[0])
      assert.ok(i >= 0 && argv[i + 1] === pair[1], 'launch 参数应包含 ' + pair.join(' '))
    }
    assert.equal(argv.includes('9999'), false, '托管参数 --port 不能被 extraArgs 覆盖')
    assert.equal(argv.includes('evil'), false, '托管参数 --model-path 必须被过滤')
    assert.equal(argv.includes('0.0.0.0'), false, '托管参数 --host 必须被过滤')
    const sidecar = path.join(dir, '.cache', 'strata', 'dsh-chat-strata.slotargs.json')
    assert.equal(fs.readFileSync(sidecar, 'utf8').trim(), JSON.stringify(['--parallel', '4', '--thinking', 'off', '--kv', 'q4_0']))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

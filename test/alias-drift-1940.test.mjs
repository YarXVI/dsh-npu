/**
 * 调用名被文件名覆盖（1.9.40）
 *
 * ## 用户反馈
 *
 * > 每次重启 DSH 的 NPU 插件都会概率出现 LING 3 的调用名变成文件名
 *
 * 截图显示：`translate` / `memory` / `vision` 都是正常用途名，
 * 只有 chat 那一行变成 `Ling-3.0-tiny-abliter...`，
 * 并出现提示「与模型同名，建议改成 chat」。
 *
 * ## 根因
 *
 * `lib/inference.mjs` 的 `project()` 里：
 *
 *     const alias = slot.backend.startsWith('llamacpp')
 *       ? (slot.alias || slot.name || path.basename(String(slot.model || '')))
 *       : slot.alias
 *
 * 而 `slot.name` 在 `backend-service.mjs` 的 `slotFor()` 里是：
 *
 *     const alias = opts.alias?.trim() ? opts.alias.trim() : base   // base = 文件主干
 *     return { ..., name: alias, alias, ... }
 *
 * 也就是：**`name` 的兜底值就是模型文件名**。
 *
 * 所以只要 `slot.alias` 在某次读写后变成空（旧配置、部分字段缺失、
 * 用户清空过输入框），这里就会拿 `slot.name` 顶上，而它是文件名。
 * 这就是「概率出现」——取决于那条配置里 alias 是否还在。
 *
 * ## 为什么要改
 *
 * `alias` 是**对外暴露的 OpenAI model id**（router 模式下还是 INI 段名）。
 * 它被文件名叫什么就变成什么，会导致：
 *   - 调用方配置的 `model: "chat"` 突然 404（名字变了）；
 *   - 名字里带 `.gguf`，在别的客户端里用不出去；
 *   - 用户以为「我没改过它，它自己变了」。
 *
 * ## 修复原则
 *
 * `slot.alias` 为空时，**不能拿 `slot.name` 兜底**——因为 `name` 的来源
 * 本身就是文件名兜底。正确的兜底顺序是：`alias` → `role` → `id`，
 * 全部不含文件名。文件名只在**完全没有语义信息**时才用，且要标记出来
 * 让界面提示用户改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../lib/config.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(here, '..', 'lib', 'inference.mjs'), 'utf8')

/** 截取 project() 函数体 */
function projectBody() {
  const i = src.indexOf('function project(')
  assert.ok(i >= 0, '应有 project()')
  const rest = src.slice(i + 10)
  const m = rest.match(/\n {2}(?:async )?function /)
  return m ? src.slice(i, i + 10 + m.index) : src.slice(i, i + 4000)
}

test('project() 不能拿 slot.name 当 alias 兜底（它就是文件名）', () => {
  /**
   * 这条就是用户报的 bug 的回归测试。
   *
   * `slot.name` 在 slotFor() 里的兜底值 = 模型文件名主干，
   * 所以 `slot.alias || slot.name` 等价于
   * 「alias 没了就用文件名」——这正是「调用名变成文件名」。
   */
  const body = projectBody()
  assert.doesNotMatch(
    body,
    /slot\.alias\s*\|\|\s*slot\.name/,
    'slot.name 本身就是文件名兜底值，不能拿它当 alias 的兜底。'
    + '用户反馈「重启后调用名概率变成文件名」就是这个表达式造成的。',
  )
})

test('project() 的 alias 兜底顺序应走 role / id，不含文件名', () => {
  const body = projectBody()
  assert.match(body, /slot\.role/, '应有的兜底顺序里包含 role（用途名比文件名有语义）')
})

test('alias 生成不依赖 path.basename(model)', () => {
  /**
   * 文件名作为**最后**手段可以，但不能是常规路径。
   * 这里只要求：不要把 basename 放在 role/id 之前。
   */
  const body = projectBody()
  const aliasLine = body.split('\n').find((l) => /const alias\s*=/.test(l))
  assert.ok(aliasLine, '应能找到 alias 定义')
  /**
   * 单行里若同时出现 role 和 basename，role 必须在前面。
   * 若 basename 在 role 之前，说明还在优先用文件名。
   */
  const rolePos = aliasLine.indexOf('role')
  const basePos = aliasLine.indexOf('basename')
  if (basePos >= 0 && rolePos >= 0) {
    assert.ok(rolePos < basePos, 'role 的优先级必须高于 basename(model)')
  }
})

test('router 模式下 alias 不能含 .gguf（会污染对外 model id）', () => {
  /**
   * 一段真实的历史注释说得很清楚：
   *   「router 模式下 alias **就是 INI 段名 = 对外 model id**」
   * 那把 `.gguf` 带进去必然出问题：
   *   - 客户端配置的 model id 突然变成 xxx.gguf；
   *   - INI 段名里有扩展名，读起来也怪。
   *
   * 1.9.20 的注释说「保留 .gguf 才能命中 _probe 的 expectModel」——
   * 那个理由针对的是**探测**，不该反过来决定对外 id。
   */
  const body = projectBody()
  /**
   * 若代码里仍以 basename(含扩展名) 作为 alias，就要求它
   * 至少不要出现在 router 路径上。这里断言：存在去掉扩展名的处理。
   */
  assert.match(body, /replace\(\/\\\.gguf\$\/i|replace\(.*gguf/i,
    'alias 若来自文件名，必须去掉 .gguf 扩展名（它是对外 model id，不是文件路径）')
})

test('slotFor() 生成的 name 与 alias 一致，不制造两套名字', () => {
  /**
   * 如果 `name` 和 `alias` 语义不同（一个是文件名、一个是用途名），
   * 那么任何「用一个兜底另一个」的写法都会在两者间摇摆。
   *
   * 要求：slotFor 里两者取同一个值，避免歧义。
   */
  const svc = fs.readFileSync(path.join(here, '..', 'lib', 'backend-service.mjs'), 'utf8')
  const i = svc.indexOf('slotFor(backendId')
  const body = svc.slice(i, i + 4000)
  assert.match(body, /name:\s*alias/, 'name 应直接等于 alias')
})

/* ---------------------------------------------- 真正的写坏路径：normalizeSlot */

/**
 * 前面那几条只覆盖了 `project()` 读取时的兜底。
 *
 * 但用户说的是「概率出现」——说明**配置里真的被写坏过**。
 * 追下去找到了源头：`normalizeSlot()` 里
 *
 *     name: str(src.name).trim() || model || id
 *
 * `model` 是**完整文件路径**。所以只要某条槽位的 `name` 字段缺失，
 * normalize 就会把完整路径写进 name；下次 `project()` 再拿 name 当 alias，
 * 调用名就变成文件名了。
 *
 * 「概率」的来源：normalize 在每次加载/保存配置时都跑，
 * 只有 name 缺失的那条会中招。
 */
function normSlot(slot) {
  return normalizeConfig({ slots: [slot] }).config.slots[0]
}

test('normalizeSlot：name 绝不能回落到完整路径', () => {
  const s = normSlot({
    id: 'chat-llamacpp-cuda',
    backend: 'llamacpp-cuda',
    model: 'D:\\LM_Studio_Models\\mods\\Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf',
    alias: '', name: '',
  })
  assert.ok(!/[\\/]/.test(s.name), `name 不能含路径分隔符，实际是 ${JSON.stringify(s.name)}`)
  assert.ok(!/^[A-Za-z]:/.test(s.name), 'name 不能是盘符路径')
})

test('normalizeSlot：name 不能带 .gguf 扩展名', () => {
  /**
   * `.gguf` 会让界面显示成「调用名是文件名」的样子，
   * 而且它是要给客户端当 model id 用的，带扩展名没法复用。
   */
  const s = normSlot({
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\m\\Ling-3.0-tiny.gguf', alias: '', name: '',
  })
  assert.doesNotMatch(s.name, /\.gguf$/i, `name 不该带扩展名，实际是 ${JSON.stringify(s.name)}`)
  /**
   * 1.9.40 更新期望：不再停在「文件名主干」，而是一步修到 role。
   *
   * 原来这里断言 `'Ling-3.0-tiny'`（主干）。但主干仍然是「文件名」形态，
   * 界面上照样是「调用名跟模型同名」的观感，用户还得手动再改一次。
   * 既然 role（chat/vision/translate）才是调用名该有的语义，就一次修到位。
   */
  assert.equal(s.name, 'chat', '应修成 role，而不是停在文件名主干')
})

test('normalizeSlot：有 alias 时 name 优先取 alias（保持两者一致）', () => {
  /**
   * 用户给槽位起了名字（alias），展示名就该用那个，
   * 而不是回落到文件名——否则界面上「调用名」和「模型」两列显示不一致。
   */
  const s = normSlot({
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\m\\Ling-3.0-tiny.gguf', alias: 'chat', name: '',
  })
  assert.equal(s.name, 'chat', 'name 应跟随 alias')
})

test('normalizeSlot：用户显式填的 name 必须原样保留', () => {
  const s = normSlot({
    id: 'x-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\m\\a.gguf', alias: '', name: '我的翻译模型',
  })
  assert.equal(s.name, '我的翻译模型', '用户填了就不能覆盖')
})

test('normalizeSlot：flm 的模型 tag 原样保留（它不是文件）', () => {
  /**
   * flm 用模型 tag（`hy-mt2-flash:1.8b`）当标识，不是 gguf 路径。
   * 不能被当成文件名切掉，也不该被强行加后缀。
   */
  const s = normSlot({ id: 'main', backend: 'flm', model: 'hy-mt2-flash:1.8b', alias: '', name: '' })
  /**
   * flm 的 tag 本身**就是**它的标识（不是文件）。
   *
   * 1.9.42 修正：上一版把这条期望改成了 `chat`，方向错了——
   * flm 的 model 没有路径也没有 .gguf，`fileStem` 原样返回，
   * 于是「主干判定」拿 tag 跟自己比必然相等，把合法标识误判成脏值。
   *
   * 现在只有 `fileStem(model) !== model`（确实是文件）才套主干规则，
   * tag 原样保留。这对用户很重要：本机 /v1/models 显示的就是这个 tag，
   * 已配置的客户端靠它调用，改名会让所有客户端失配。
   */
  assert.equal(s.name, 'hy-mt2-flash:1.8b', 'flm tag 是合法标识，应原样保留')
  assert.equal(s.model, 'hy-mt2-flash:1.8b', 'model 字段必须原样保留')
})

test('回归用户场景：完整路径模型 → name 是可读主干，不是文件名也不是路径', () => {
  /**
   * 用户截图里那一行：Ling-3.0-tiny-abliter... 显示在「调用名」列。
   * 期望：要么是用户设的 alias（chat），要么是去扩展名的主干，
   * 绝不能是 `D:\...\xxx.gguf`。
   */
  const s = normSlot({
    id: 'chat-llamacpp-cuda',
    backend: 'llamacpp-cuda',
    model: 'D:\\LM_Studio_Models\\mods\\Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf',
    alias: '', name: '',
  })
  assert.equal(s.name, 'chat', '应修成 role（用途名），不是文件名主干')
  assert.ok(!s.name.includes('\\\\'), '不能有双反斜杠')
  assert.ok(!s.name.startsWith('D:'), '不能以盘符开头')
})

/* ------------------------------------------- 存量脏数据的自愈（用户实际状况） */

/**
 * 用户说的是「每次重启都概率出现」——说明**配置里已经存着坏值**。
 * 只改 normalize 的兜底顺序救不了：`...src` 会把坏值原样带过来，
 * 因为 `str(src.name).trim()` 非空就直接用。
 *
 * 所以必须有一条**显式识别并修正**的逻辑。
 */
test('存量自愈：name 是完整路径时要修掉', () => {
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\LM\\Ling-3.0-tiny.gguf',
    alias: '', name: 'D:\\LM\\Ling-3.0-tiny.gguf',
  }] })
  const s = r.config.slots[0]
  assert.ok(!/[\\/]/.test(s.name), `name 不该是路径，实际 ${JSON.stringify(s.name)}`)
  assert.ok(r.warnings.some((w) => w.includes('调用名')), '应有一条自愈告警，让用户知道改了什么')
})

test('存量自愈：name 是文件名时要修掉', () => {
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\LM\\Ling-3.0-tiny.gguf',
    alias: '', name: 'Ling-3.0-tiny.gguf',
  }] })
  assert.doesNotMatch(r.config.slots[0].name, /\.gguf$/i)
  assert.equal(r.config.slots[0].name, 'chat', '应修成 role')
})

test('存量自愈：alias 和 name 都是文件名时两个都修（顺序敏感）', () => {
  /**
   * 修 name 时要参考 alias。若先修 name 再修 alias，
   * name 会拿到尚未修正的脏 alias，结果还是脏的。
   */
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\LM\\Ling-3.0-tiny.gguf',
    alias: 'Ling-3.0-tiny.gguf', name: 'Ling-3.0-tiny.gguf',
  }] })
  const s = r.config.slots[0]
  assert.doesNotMatch(s.alias, /\.gguf$/i, 'alias 要修')
  assert.doesNotMatch(s.name, /\.gguf$/i, 'name 也要修')
  assert.equal(s.alias, 'chat')
  assert.equal(s.name, 'chat')
})

test('存量自愈是幂等的：修完再 normalize 一次不该再变', () => {
  /**
   * 这条很重要——用户每次重启都会跑 normalize。
   * 如果不幂等，就会出现「这次修好、下次又变」的循环，
   * 正是用户描述的那种「概率出现」的体感。
   */
  const dirty = { slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\LM\\Ling-3.0-tiny.gguf',
    alias: 'Ling-3.0-tiny.gguf', name: 'Ling-3.0-tiny.gguf',
  }] }
  const once = normalizeConfig(dirty).config
  const twice = normalizeConfig(once).config
  assert.deepEqual(twice.slots[0].name, once.slots[0].name, '第二次不该变')
  assert.deepEqual(twice.slots[0].alias, once.slots[0].alias, '第二次不该变')
  assert.equal(normalizeConfig(once).warnings.filter((w) => w.includes('调用名')).length, 0,
    '修好之后不该再报自愈告警')
})

test('干净配置不该被这条自愈误伤', () => {
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: 'D:\\LM\\Ling-3.0-tiny.gguf',
    alias: 'chat', name: 'chat',
  }] })
  assert.equal(r.warnings.filter((w) => w.includes('调用名')).length, 0, '不该有自愈告警')
})

/* ----------------------------- 对端真实形态：alias = 文件名主干（无 .gguf、无路径） */

/**
 * 这是「概率出现」的最后一环，也是我最初漏掉的一种脏值。
 *
 * 对端实际配置：
 *   alias = "Ling-3.0-tiny-abliterated-APEX-I-Compact"
 *   model = "D:\...\Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf"
 *
 * 它既没有路径分隔符、也没有 `.gguf` 后缀，所以「路径」和「文件后缀」
 * 两条规则都识别不出来，但用户看到的正是「调用名变成了文件名」，
 * 界面上还会提示「与模型同名，建议改成 chat」。
 */
const PEER_MODEL = 'D:\\LM_Studio_Models\\mods\\Ling-3.0-tiny-abliterated-APEX-GGUF\\Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf'
const PEER_STEM = 'Ling-3.0-tiny-abliterated-APEX-I-Compact'

test('存量自愈：alias 等于模型文件名主干时也要修（对端真实形态）', () => {
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: PEER_MODEL, alias: PEER_STEM, name: PEER_STEM, role: 'chat',
  }] })
  const s = r.config.slots[0]
  assert.equal(s.alias, 'chat', 'alias 是文件名主干时应修成 role')
  assert.equal(s.name, 'chat')
  assert.ok(r.warnings.some((w) => w.includes('调用名')), '应告知用户改了什么')
})

test('用户自己起的名字不能被误判成文件名', () => {
  /**
   * 反例保护：如果自愈规则太激进，用户起的名也会被改掉，
   * 那是比原 bug 更糟的体验（用户设了名字，重启后没了）。
   */
  for (const own of ['chat', '对话模型', 'my-ling', 'translate']) {
    const r = normalizeConfig({ slots: [{
      id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
      model: PEER_MODEL, alias: own, name: own, role: 'chat',
    }] })
    assert.equal(r.config.slots[0].alias, own, `用户起的名字 ${JSON.stringify(own)} 不该被改`)
    assert.equal(r.warnings.filter((w) => w.includes('调用名')).length, 0, `不该对 ${own} 报自愈`)
  }
})

test('带量化后缀的别名也算文件名（如 xxx-Q4_K_M）', () => {
  const r = normalizeConfig({ slots: [{
    id: 'chat-llamacpp-cuda', backend: 'llamacpp-cuda',
    model: PEER_MODEL, alias: PEER_STEM + '-Q4_K_M', name: PEER_STEM + '-Q4_K_M', role: 'chat',
  }] })
  assert.equal(r.config.slots[0].alias, 'chat', '主干 + 量化后缀也是文件名形态')
})

/* ---------------------------------- flm tag 不该被当成文件名（1.9.42 回归） */

/**
 * 这条是 1.9.40 引入「主干判定」时**自己弄坏的**，本机实测撞到。
 *
 * flm 的 model 是模型标识（`hy-mt2-flash:1.8b`），不是文件路径。
 * 但 `fileStem` 对「无路径、无 .gguf」的值原样返回，于是
 * `looksLikeModelStem(name)` 拿 tag 跟它自己比 → 必然相等 → 判为脏
 * → 把用户合法的 tag 改成了 `chat`。
 *
 * 危害：用户本机 /v1/models 显示的是 `hy-mt2-flash:1.8b`，
 * 已配置的客户端靠这个名字调；重启后变成 `chat`，客户端全部失配。
 */
test('flm 的模型 tag 不能被当成文件名主干', () => {
  const s = normSlot({ id: 'main', backend: 'flm', model: 'hy-mt2-flash:1.8b', alias: '', name: 'hy-mt2-flash:1.8b', role: 'chat' })
  assert.equal(s.name, 'hy-mt2-flash:1.8b', 'flm tag 是合法标识，不该被改')
  assert.equal(s.model, 'hy-mt2-flash:1.8b', 'model 必须原样保留')
})

test('只有 model 真是文件时，主干才判脏', () => {
  /**
   * 判据是 `fileStem(model) !== model`：
   *   - 有路径 / 有 .gguf → 做过剥离 → 是文件 → 主干可判脏
   *   - 纯 tag           → 没剥离过 → 不是文件 → 不套主干规则
   */
  // 是文件 → 自愈
  const fileSlot = normSlot({
    id: 'c', backend: 'llamacpp-cuda', model: 'D:\\m\\Ling-3.0-tiny.gguf',
    alias: 'Ling-3.0-tiny', name: 'Ling-3.0-tiny', role: 'chat',
  })
  assert.equal(fileSlot.alias, 'chat', '文件形态应该自愈')

  // 不是文件 → 不动
  const tagSlot = normSlot({
    id: 't', backend: 'flm', model: 'some-tag:2b',
    alias: '', name: 'some-tag:2b', role: 'chat',
  })
  assert.equal(tagSlot.name, 'some-tag:2b', 'tag 形态不该被自愈')
})

test('用户自定义的中文调用名永远不动', () => {
  /**
   * 自愈只该针对「明显是文件名」的值。用户特意起的中文名/业务名
   * 必须原样保留——否则改名就等于悄悄破坏用户的客户端配置。
   */
  const s = normSlot({
    id: 'c', backend: 'llamacpp-cuda', model: 'D:\\m\\Qwen2.5-1.5B.gguf',
    alias: '对话模型', name: '对话模型', role: 'chat',
  })
  assert.equal(s.alias, '对话模型')
  assert.equal(s.name, '对话模型')
})

test('用户显式改名为模型同干名（aliasExplicit:true）时不再被 normalizeSlot 覆写回 role', () => {
  const { config, warnings } = normalizeConfig({
    schema: 2,
    backendPref: 'strata-cuda',
    slots: [{
      id: 'chat-strata-cuda',
      backend: 'strata-cuda',
      model: 'D:\\DSHQK\\SuiXin\\Mods\\Strata\\models\\qwen4-35b-a3b',
      role: 'chat',
      alias: 'Qwen4-35B-A3B',
      aliasExplicit: true,
    }],
  })
  assert.equal(config.slots[0].alias, 'Qwen4-35B-A3B', '用户显式别名必须保留')
  assert.equal(config.slots[0].aliasExplicit, true)
  assert.equal(warnings.some((w) => w.includes('Qwen4-35B-A3B')), false, '不应误报脏数据警告')
})

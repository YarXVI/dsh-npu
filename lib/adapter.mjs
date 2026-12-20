/**
 * 自带 LLM adapter：把 dsh-npu 的本地代理接进 ctx.llm，不依赖 llm-pi-ai 的配置行。
 *
 * 契约来自 @deepseek-ai/dsh-llm 的 registerAdapter：
 *   listModels(provider)            → [{ provider, id, name, inputModalities }]
 *   resolveModel(provider, model)   → { provider, id, name, inputModalities, context:{contextWindow} }
 *   prepareCall(provider, model)    → { model, stream(options) }
 *   stream(options)                 → AsyncGenerator<StreamChunk>
 *
 * StreamChunk 种类：
 *   { type:'block-start', index, blockType:'text'|'reasoning' }
 *   { type:'text-delta', index, text } / { type:'reasoning-delta', index, text }
 *   { type:'block-end', index, block:{ type:'text', text } }
 *   { type:'usage', usage:{ inputTokens, outputTokens, totalTokens } }
*   { type:'finish', reason:{ kind:'stop'|'max-tokens'|'error'|'aborted' } }
 */
import { randomUUID } from 'node:crypto'

/** DSH 的 Message → OpenAI messages */
function toOpenAIMessages(messages) {
  const out = []
  for (const m of messages || []) {
    const raw = m.content
    const blocks = Array.isArray(raw) ? raw : []
    // 工具结果消息：OpenAI 需要 role=tool + tool_call_id
    if (m.role === 'tool') {
      const txt = typeof raw === 'string' ? raw : blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
      out.push({ role: 'tool', tool_call_id: m.toolCallId || m.tool_call_id || '', content: txt || '' })
      continue
    }
    // DSH 的 developer 消息是工具增删等增量指令；OpenAI 兼容的本地聊天模板通常没有 developer
    // 角色，按最接近的 system 语义发送（不能当 user，否则会被当成用户指令）。
    const role = m.role === 'assistant' ? 'assistant' : (m.role === 'system' || m.role === 'developer') ? 'system' : 'user'
    if (typeof raw === 'string') {
      out.push({ role, content: raw })
      continue
    }
    const parts = []
    const calls = []
    for (const block of blocks) {
      if (!block) continue
      if (block.type === 'text' && block.text) parts.push(block.text)
      else if (block.type === 'tool-call') calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments || '{}' } })
      // 图片等其它块暂时丢弃：FLM 的视觉输入还没接
    }
    if (role === 'assistant') {
      const msg = { role, content: parts.length ? parts.join('\n') : (calls.length ? null : '') }
      if (calls.length) msg.tool_calls = calls
      out.push(msg)
    } else if (parts.length) {
      out.push({ role, content: parts.join('\n') })
    }
  }
  return out
}

function mapFinish(reason) {
  if (reason === 'length') return { kind: 'max-tokens' }
  if (reason === 'tool_calls') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/** 工具调用参数必须是可解析的 JSON（空串按 {} 处理）；截断的半截 JSON 不算完整调用 */
function validToolArguments(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return true
  try { JSON.parse(s); return true } catch { return false }
}


/**
 * 1.9.130：从 DSH PTC 的 `tools:sdk` 系统段提取允许的 SDK 工具名。
 *
 * PTC 会话只向模型声明 `run_code`，真正的工具（web_search/read/pwsh…）以
 * TypeScript `tools.<name>(args)` 形式存在于 SDK 绑定里。本地 Qwen4 有时不写
 * run_code 程序，而是直接吐 Qwen 原生 `<tool_call><function=web_search>…`；
 * Strata 对未声明的函数不会解析成 tool_calls，只把它当正文返回。
 * 这里从 SDK 声明区（interface ToolArgsMap 里两空格缩进的成员）取得白名单，
 * 只桥接真实存在的工具，绝不执行模型凭空编造的名字。
 */
export function ptcToolNamesFromMessages(messages) {
  const names = new Set()
  let sawSdk = false
  for (const m of messages || []) {
    if (!m) continue
    const blocks = Array.isArray(m.content) ? m.content : (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : [])
    for (const b of blocks) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') continue
      const text = b.text
      if (!text.includes('## Writing code for run_code') || !text.includes('interface ToolArgsMap')) continue
      sawSdk = true
      for (const hit of text.matchAll(/^ {2}(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$-]*))\??:\s*\{/gm)) {
        const name = hit[1] || hit[2] || hit[3]
        if (name && /^[A-Za-z_$][\w$-]*$/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name)) names.add(name)
      }
    }
  }
  return sawSdk && names.size ? names : null
}

function parseQwenParamValue(raw) {
  const t = String(raw == null ? '' : raw).trim()
  if (!t) return ''
  try { return JSON.parse(t) } catch { return t }
}

/**
 * 解析 Qwen 原生工具调用文本（纯 XML 或 JSON 形式），并要求每个函数名都在白名单里。
 * 返回 `{ calls, restText }`；格式不对/混入未声明工具则返回 null（调用方按原文显示，不吞答案）。
 */
export function parseQwenToolCallContent(raw, allowedNames) {
  const src = String(raw == null ? '' : raw)
  if (!src.includes('<tool_call')) return null
  const allowed = allowedNames instanceof Set ? allowedNames : new Set(allowedNames || [])
  const blockRe = /<\s*tool_call\b[^>]*>([\s\S]*?)<\s*\/\s*tool_call\s*>/g
  const calls = []
  let restText = ''
  let last = 0
  let matched = false
  let m
  while ((m = blockRe.exec(src))) {
    matched = true
    restText += src.slice(last, m.index)
    last = m.index + m[0].length
    const inner = m[1].trim()
    let name = ''
    let args = null
    if (inner.startsWith('{')) {
      try {
        const j = JSON.parse(inner)
        name = String(j.name || (j.function && j.function.name) || '')
        let a = j.arguments != null ? j.arguments : (j.parameters != null ? j.parameters : (j.function ? j.function.arguments : {}))
        if (typeof a === 'string') a = JSON.parse(a)
        args = a == null ? {} : a
      } catch { return null }
    } else {
      const fn = /<\s*function\s*=\s*["']?([A-Za-z_$][\w$-]*)["']?\s*>/.exec(inner)
        || /<\s*function\s+name\s*=\s*["']([^"']+)["'][^>]*>/.exec(inner)
      if (!fn) return null
      name = fn[1]
      args = {}
      const body = inner.slice(fn.index + fn[0].length)
      const paramRe = /<\s*parameter\s*(?:=\s*["']?([A-Za-z_$][\w$-]*)["']?|name\s*=\s*["']([^"']+)["'])\s*>([\s\S]*?)<\s*\/\s*parameter\s*>/g
      let pm
      while ((pm = paramRe.exec(body))) {
        const key = pm[1] || pm[2]
        if (!key) return null
        args[key] = parseQwenParamValue(pm[3])
      }
      const leftover = body.replace(paramRe, '').replace(/<\s*\/\s*function\s*>/g, '').trim()
      if (leftover) return null
    }
    if (!name || !/^[A-Za-z_$][\w$-]*$/.test(name)) return null
    if (name !== 'run_code' && !allowed.has(name)) return null
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null
    calls.push({ name, args })
  }
  if (!matched || !calls.length) return null
  restText += src.slice(last)
  if (/<\s*tool_call\b/i.test(restText)) return null
  return { calls, restText }
}

/** 把解析出的原生工具调用包装成一个 DSH PTC 的 run_code 工具调用 */
export function buildPtcRunCodeCall(calls) {
  const id = 'call_ptc_' + randomUUID().replace(/-/g, '').slice(0, 24)
  if (calls.length === 1 && calls[0].name === 'run_code' && typeof calls[0].args.code === 'string') {
    const a = calls[0].args
    const args = { code: a.code, description: typeof a.description === 'string' && a.description.trim() ? a.description : '执行模型生成的程序' }
    if (typeof a.timeoutMs === 'number') args.timeoutMs = a.timeoutMs
    return { id, name: 'run_code', arguments: JSON.stringify(args) }
  }
  const invoke = (c) => 'await tools[' + JSON.stringify(c.name) + '](' + JSON.stringify(c.args) + ')'
  const code = calls.length === 1
    ? 'return ' + invoke(calls[0]) + ';'
    : 'const results = [];\n' + calls.map((c) => 'results.push(' + invoke(c) + ');').join('\n') + '\nreturn results;'
  const unique = [...new Set(calls.map((c) => c.name))]
  const description = '调用 ' + unique.join('、') + ' 获取所需信息'
  return { id, name: 'run_code', arguments: JSON.stringify({ code, description }) }
}
export function createAdapter(opts) {
  const { models, log, ensure } = opts
  // 端口可能在运行期变化（或配置与实际不一致），所以每次请求都重新取
  const endpoint = () => (typeof opts.getBaseURL === 'function' ? opts.getBaseURL() : opts.baseURL)
  const byId = new Map(models.map((m) => [m.id, m]))

  function info(provider, model) {
    const id = typeof model === 'string' ? model : model?.id
    const m = byId.get(id)
    if (!m) throw new Error(`unknown model ${id || '(missing)'}`)
    return {
      provider,
      id,
      name: m.name || id,
      inputModalities: ['text'],
      context: { contextWindow: m.contextWindow || 8192 }
    }
  }

  const adapter = {
    // 注册时 llm 服务先要这两个：providerInfo 必须原样带回 id，且 name 非空
    providerInfo(provider) {
      return { id: provider, name: opts.displayName || '本机 NPU' }
    },
    providerRetryPolicy() {
      return undefined   // 交给 llm 服务用默认重试策略
    },

    async listModels(provider) {
      return models.map((m) => ({
        provider,
        id: m.id,
        name: m.name || m.id,
        inputModalities: ['text']
      }))
    },

    async resolveModel(provider, model) {
      return info(provider, model)
    },

    /**
     * 1.9.100：宿主 `LlmAdapter` 新契约要求这两个**同步**方法。
     *
     * 现场：DSH 在切换模型时做上下文压缩，`ctx.llm.imageRequestPricing(provider, model)`
     * 同步解析并按路由计价；我们的 adapter 没有这个方法 →
     *   TypeError: adapter.imageRequestPricing is not a function
     * 整个切换失败（MODEL_SWITCH_COMPACTION），用户看到「本运行失败」。
     *
     * 本插件接的模型全部是纯文本（inputModalities: ['text']），不产生图片 token：
     * 按契约返回 undefined（= 不声明图片计费），token meter 用文本计价即可。
     */
    imageRequestPricing(_provider, _model) {
      return undefined
    },
    /**
     * 纯文本路由不缩放图片：原样返回宿主给的尺寸与字节预算。
     * 审计修复：DSH 0.3.0-rc.3 的 ImageRequestTarget 字段名是 maxImageBytes / imageTargetBytes；
     * 旧实现的 maxBytes 是 undefined 字段，真正有图片走该路由时 attachment-local.validateTarget()
     * 会直接抛 INVALID_ATTACHMENT_REF。与 LlmAdapter 基线的默认实现保持同一形状。
     */
    imageRequestTarget(_provider, _model, image) {
      const w = Number(image && image.width) || 0
      const h = Number(image && image.height) || 0
      const bytes = Number(image && image.bytes) || 0
      return { width: w, height: h, maxImageBytes: bytes, imageTargetBytes: bytes }
    },

    async prepareCall(provider, model) {
      const resolved = info(provider, model)
      return {
        model: resolved,
        stream: (options) => adapter.stream({ ...options, model: resolved })
      }
    },

    async *stream(options) {
      const modelId = typeof options.model === 'string' ? options.model : options.model?.id
      const m = byId.get(modelId)
      if (!m) throw new Error(`unknown model ${modelId || '(missing)'}`)
      options.signal?.throwIfAborted()
      // ensure 按实际请求的模型准备，不再误启动配置中的第一个模型。
      if (ensure) await ensure(modelId, options.signal)
      options.signal?.throwIfAborted()
      /**
       * 审计修复：DSH 的 GenerateOptions.system 是『一次性调用方的系统提示，要先于 messages 发送』。
       * 之前完全没读它 —— 会话标题（dsh-session-title-llm）就是 messages:[user]+system:…，
       * 结果标题模型收不到生成标题的指令。这里按契约前置到 messages。
       */
      const messages = toOpenAIMessages(options.messages)
      const system = typeof options.system === 'string' ? options.system.trim() : ''
      if (system) messages.unshift({ role: 'system', content: system })
      const body = {
        model: modelId,
        messages,
        stream: true,
        // FLM 只有带上这个才会在流末尾发 usage
        stream_options: { include_usage: true }
      }
      if (options.temperature !== undefined) body.temperature = options.temperature
      if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
      if (Array.isArray(options.tools) && options.tools.length) {
        body.tools = options.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } }
        }))
        body.tool_choice = 'auto'
      }
      if (m.think === false) body.think = false
      if (m.extraBody) Object.assign(body, m.extraBody)
      body.model = modelId

      const res = await fetch(`${endpoint()}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: options.signal
      })
      if (!res.ok) {
        let detail = ''
        try { detail = (await res.text()).slice(0, 300) } catch { /* ignore */ }
        throw new Error(`npu-local ${res.status}: ${detail}`)
      }

      const ctype = (res.headers.get('content-type') || '').toLowerCase()
      // 后端没按 SSE 回：一次性 JSON
      /**
       * 第五轮 R5-ADP-02：JSON 回退分支必须与 SSE 分支等价，不能只取 message.content。
       * 上游有时对 stream:true 仍返回整段 JSON：message.reasoning_content 要出 reasoning 块，
       * message.tool_calls 要逐个出 tool-call 块（含 tool-call-delta/block-end），否则工具调用
       * 与思考内容被静默丢弃，finish 却仍报 tool-calls。
       */
      if (!res.body || ctype.indexOf('application/json') === 0) {
        const data = await res.json()
        const choice = data?.choices?.[0] || {}
        const msg = choice.message || {}
        const reasoningText = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : ''
        if (reasoningText) {
          yield { type: 'block-start', index: 1, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index: 1, text: reasoningText }
          yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoningText } }
        }
        const text = typeof msg.content === 'string' ? msg.content : ''
        if (text) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        }
        const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
        let badToolArgs = false
        for (let i = 0; i < calls.length; i += 1) {
          const tc = calls[i] || {}
          const fn = tc.function || {}
          const id = String(tc.id || ('call_' + i))
          const name = String(fn.name || '')
          let args = ''
          if (typeof fn.arguments === 'string') args = fn.arguments
          else if (fn.arguments == null) args = '{}'
          else { try { args = JSON.stringify(fn.arguments) } catch { args = '' } }
          if (!validToolArguments(args)) badToolArgs = true
          const index = 2 + i
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args || '{}' } }
        }
        yield { type: 'usage', usage: usageOf(data?.usage) }
        if (badToolArgs) {
          yield { type: 'finish', reason: { kind: 'error' } }
          return
        }
        const finishReason = choice.finish_reason || (calls.length ? 'tool_calls' : undefined)
        yield { type: 'finish', reason: mapFinish(finishReason) }
        return
      }

      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let text = ''
      let reasoning = ''
      let textStarted = false
      let reasoningStarted = false
      let usage = null
      let finish = null
      let streamDone = false
      const toolCalls = []
      /**
       * 1.9.130：DSH PTC 兼容桥。PTC 只声明 run_code，本地 Qwen4 却可能直接吐
       * Qwen 原生 `<tool_call><function=web_search>…`。Strata 对未声明函数把它们留作正文；
       * 这里在 adapter 层拦截这类原生调用（仅在 tools 含 run_code 且 SDK 白名单可提取时），
       * 翻译成一条 DSH 标准的 run_code 工具调用，由 PTC 运行时真正执行 tools.xxx。
       */
      const ptcAllowed = Array.isArray(options.tools) && options.tools.some((t) => t && t.name === 'run_code')
        ? ptcToolNamesFromMessages(options.messages) : null
      const ptcBridge = !!(ptcAllowed && ptcAllowed.size)
      const PTC_OPEN = '<tool_call>'
      let ptcHeld = ''
      let ptcCapture = null
      let emittedText = ''
      const ptcBridgedCalls = []

      const emitTextChunk = function* (chunk) {
        if (!chunk) return
        if (!textStarted) { textStarted = true; yield { type: 'block-start', index: 0, blockType: 'text' } }
        emittedText += chunk
        yield { type: 'text-delta', index: 0, text: chunk }
      }

      const appendContent = function* (delta) {
        if (!ptcBridge) { yield* emitTextChunk(delta); return }
        if (ptcCapture !== null) { ptcCapture += delta; return }
        ptcHeld += delta
        const at = ptcHeld.indexOf(PTC_OPEN)
        if (at >= 0) {
          const before = ptcHeld.slice(0, at)
          ptcCapture = ptcHeld.slice(at)
          ptcHeld = ''
          // 开头的换行/空白不单独生成一个空正文块
          if (before && before.trim()) yield* emitTextChunk(before)
          return
        }
        // 只扣住可能是 `<tool_call>` 前缀的尾部，其它正文立即流式发出
        let keep = 0
        for (let n = Math.min(PTC_OPEN.length - 1, ptcHeld.length); n >= 1; n -= 1) {
          if (PTC_OPEN.startsWith(ptcHeld.slice(-n))) { keep = n; break }
        }
        const flush = ptcHeld.slice(0, ptcHeld.length - keep)
        ptcHeld = keep ? ptcHeld.slice(-keep) : ''
        if (flush) yield* emitTextChunk(flush)
      }

      const handle = function* (line) {
        let t = line.trim()
        if (!t || t.charAt(0) === ':') return
        if (t.startsWith('data:')) t = t.slice(5).trim()
        if (t === '[DONE]') { streamDone = true; return }
        if (!t) return
        let obj
        try { obj = JSON.parse(t) } catch { return }
        if (obj.usage) usage = obj.usage
        const c = obj.choices && obj.choices[0]
        if (!c) return
        const d = c.delta || {}
        if (d.reasoning_content) {
          if (!reasoningStarted) { reasoningStarted = true; yield { type: 'block-start', index: 1, blockType: 'reasoning' } }
          reasoning += d.reasoning_content
          yield { type: 'reasoning-delta', index: 1, text: d.reasoning_content }
        }
        if (d.content) {
          text += d.content
          yield* appendContent(d.content)
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = tc.index || 0
            const slot = toolCalls[i] || (toolCalls[i] = { id: '', name: '', arguments: '', blockIndex: 2 + i, started: false })
            if (tc.id) slot.id = tc.id
            if (tc.function && tc.function.name) slot.name += tc.function.name
            const delta = (tc.function && tc.function.arguments) || ''
            if (delta) slot.arguments += delta
            if (!slot.started) {
              slot.started = true
              yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' }
            }
            // 第五轮 R5-ADP-01：name 首帧可能省略。绝不能发出自有属性 name: undefined ——
            // DSH AssistantStreamAccumulator 要求「有 name 属性则必须是 string」，否则抛 TypeError。
            const deltaChunk = { type: 'tool-call-delta', index: slot.blockIndex, id: slot.id, argumentsDelta: delta }
            if (slot.name) deltaChunk.name = slot.name
            yield deltaChunk
          }
        }
        if (c.finish_reason) finish = c.finish_reason
      }

      try {
        while (!streamDone) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let nl = buf.indexOf('\n')
          while (nl >= 0 && !streamDone) {
            const line = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            yield* handle(line)
            nl = buf.indexOf('\n')
          }
        }
        buf += dec.decode()
        if (!streamDone && buf.trim()) yield* handle(buf)

        /** 1.9.130：PTC 桥收尾 —— 把拦截到的 Qwen 原生调用转成 run_code tool-call 块 */
        if (ptcBridge) {
          if (ptcCapture !== null) {
            const rawCapture = ptcCapture
            ptcCapture = null
            const parsed = parseQwenToolCallContent(rawCapture, ptcAllowed)
            const directRunCode = parsed && parsed.calls.some((c) => c.name === 'run_code')
            const usable = parsed && (!directRunCode || (parsed.calls.length === 1 && typeof parsed.calls[0].args.code === 'string'))
            if (usable) {
              if (parsed.restText && parsed.restText.trim()) yield* emitTextChunk(parsed.restText)
              const synth = buildPtcRunCodeCall(parsed.calls)
              let maxIndex = 1
              for (const slot of toolCalls) if (slot && slot.started) maxIndex = Math.max(maxIndex, slot.blockIndex)
              const bi = maxIndex + 1
              yield { type: 'block-start', index: bi, blockType: 'tool-call' }
              yield { type: 'tool-call-delta', index: bi, id: synth.id, name: synth.name, argumentsDelta: synth.arguments }
              yield { type: 'block-end', index: bi, block: { type: 'tool-call', id: synth.id, name: synth.name, arguments: synth.arguments } }
              ptcBridgedCalls.push(synth)
            } else {
              yield* emitTextChunk(rawCapture)
            }
          } else if (ptcHeld) {
            const held = ptcHeld
            ptcHeld = ''
            yield* emitTextChunk(held)
          }
        }

        if (reasoningStarted) yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoning } }
        if (textStarted) yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedText } }
        /**
         * 第五轮 R5-ADP-03：上游未发 finish_reason / [DONE] 就结束（截断）时不能按完整成功收尾。
         * 旧实现仍发 block-end（半截 tool_call arguments 成成品）并 finish=stop。
         * 现在：缺完成标记或 tool_call 参数不是合法 JSON → 不把工具调用作为已完成块下发，
         * finish 统一为 error，让 DSH 知道本轮输出不完整，而不是静默执行/当成功回答。
         */
        const toolCallsHaveBadArgs = toolCalls.some((slot) => slot && slot.started && !validToolArguments(slot.arguments))
        const completionSeen = !!finish || streamDone || ptcBridgedCalls.length > 0
        const truncated = !completionSeen || toolCallsHaveBadArgs
        if (!truncated) {
          for (const slot of toolCalls) {
            if (slot && slot.started) yield { type: 'block-end', index: slot.blockIndex, block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.arguments || '{}' } }
          }
        }
        yield { type: 'usage', usage: usageOf(usage) }
        if (truncated) {
          yield { type: 'finish', reason: { kind: 'error' } }
          return
        }
        yield { type: 'finish', reason: mapFinish(ptcBridgedCalls.length ? 'tool_calls' : finish) }
      } finally {
        try { await reader.cancel() } catch { /* 上游已经断开 */ }
        reader.releaseLock()
      }
    }
  }

  return adapter
}

function usageOf(u) {
  if (!u) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  return {
    inputTokens: u.prompt_tokens || 0,
    outputTokens: u.completion_tokens || 0,
    totalTokens: u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0)
  }
}

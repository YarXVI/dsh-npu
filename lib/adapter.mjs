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
  const list = messages || []
  let lastUserIdx = -1
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] && list[i].role === 'user') lastUserIdx = i
  }
  const out = []
  for (let idx = 0; idx < list.length; idx += 1) {
    const m = list[idx]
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
    const reasoningParts = []
    const calls = []
    for (const block of blocks) {
      if (!block) continue
      if (block.type === 'text' && block.text) parts.push(block.text)
      else if (block.type === 'reasoning' && block.text && role === 'assistant') reasoningParts.push(block.text)
      else if (block.type === 'tool-call') calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments || '{}' } })
      // 图片等其它块暂时丢弃：FLM 的视觉输入还没接
    }
    if (role === 'assistant') {
      const msg = { role, content: parts.length ? parts.join('\n') : (calls.length ? null : '') }
      if (idx > lastUserIdx && reasoningParts.length) msg.reasoning_content = reasoningParts.join('\n')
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

/** 从 OpenAI delta/message 提取结构化思维链文本（兼容 reasoning_content 与 reasoning） */
function structuredReasoningOf(obj) {
  if (!obj || typeof obj !== 'object') return ''
  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content) return obj.reasoning_content
  if (typeof obj.reasoning === 'string' && obj.reasoning) return obj.reasoning
  return ''
}

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

/**
 * 兜底拆分 `<think>...</think>`（仅在后端未返回结构化 reasoning_content/reasoning 时使用）。
 * 规则：
 * - 含成对 `<think>...</think>`，或文本以 `<think>` 开头（截断在思考中）时才拆分；
 *   正文中间孤立出现的 `<think>`（如讲解标签用法）原样保留为 text，避免误拆。
 * - `</think>` 后紧跟的纯空白前缀丢弃，避免在正文/工具调用前产生空白块。
 */
export function splitThinkContent(raw) {
  const src = typeof raw === 'string' ? raw : ''
  if (!src) return []
  const firstOpen = src.indexOf(THINK_OPEN)
  if (firstOpen < 0) return [{ type: 'text', text: src }]
  const hasClose = src.indexOf(THINK_CLOSE, firstOpen + THINK_OPEN.length) >= 0
  const startsWithThink = src.slice(0, firstOpen).trim() === ''
  if (!hasClose && !startsWithThink) return [{ type: 'text', text: src }]

  const segments = []
  let pos = 0
  let trimLeading = false
  while (pos < src.length) {
    const openAt = src.indexOf(THINK_OPEN, pos)
    if (openAt < 0) {
      let rest = src.slice(pos)
      if (trimLeading) rest = rest.replace(/^\s+/, '')
      if (rest) segments.push({ type: 'text', text: rest })
      break
    }
    let before = src.slice(pos, openAt)
    if (trimLeading) before = before.replace(/^\s+/, '')
    if (before && (segments.length > 0 || before.trim() !== '')) segments.push({ type: 'text', text: before })
    const innerStart = openAt + THINK_OPEN.length
    const closeAt = src.indexOf(THINK_CLOSE, innerStart)
    if (closeAt < 0) {
      const tail = src.slice(innerStart)
      if (tail) segments.push({ type: 'reasoning', text: tail })
      break
    }
    const inner = src.slice(innerStart, closeAt)
    if (inner) segments.push({ type: 'reasoning', text: inner })
    pos = closeAt + THINK_CLOSE.length
    trimLeading = true
  }
  return segments
}

/** 计算 buf 尾部与 tag 前缀的最长重合长度（用于跨 chunk 标签边界扣留） */
function tagPrefixOverlap(buf, tag) {
  const limit = Math.min(tag.length - 1, buf.length)
  for (let n = limit; n >= 1; n -= 1) {
    if (tag.startsWith(buf.slice(-n))) return n
  }
  return 0
}

/** 工具调用参数必须是可解析的 JSON（空串按 {} 处理）；截断的半截 JSON 不算完整调用 */
function validToolArguments(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return true
  try { JSON.parse(s); return true } catch { return false }
}


const PTC_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stripTsLineComment(rawLine) {
  let inStr = ''
  let escaped = false
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i]
    if (inStr) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === inStr) inStr = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue }
    if (ch === '/' && rawLine[i + 1] === '/') {
      return rawLine.slice(0, i)
    }
  }
  return rawLine
}

function extractBraceBlockMembers(text, headerRe) {
  const out = []
  let m
  while ((m = headerRe.exec(text))) {
    const start = m.index + m[0].length
    let depth = 1
    let i = start
    let block = ''
    while (i < text.length && depth > 0) {
      const ch = text[i]
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      if (depth > 0) block += ch
      i += 1
    }
    // 按大括号深度逐行只取顶层（depth === 0）成员名，避免把参数字段误当工具名
    let lineDepth = 0
    for (const rawLine of block.split(/\r?\n/)) {
      const line = stripTsLineComment(rawLine)
      if (lineDepth === 0) {
        const hit = /^\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$-]*))\??\s*(?::|\()/.exec(line)
        const name = hit && (hit[1] || hit[2] || hit[3])
        if (name && /^[A-Za-z_$][\w$-]*$/.test(name) && !PTC_FORBIDDEN_KEYS.has(name)) out.push(name)
      }
      for (const ch of line) {
        if (ch === '{') lineDepth += 1
        else if (ch === '}') lineDepth = Math.max(0, lineDepth - 1)
      }
    }
  }
  return out
}

/**
 * 1.9.130+：从 DSH PTC 的 `tools:sdk` 系统段提取允许的 SDK 工具名。
 *
 * PTC 会话只向模型声明 `run_code`，真正的工具（web_search/read/pwsh…）以
 * TypeScript `tools.<name>(args)` 形式存在于 SDK 绑定里。本地 Qwen4 有时不写
 * run_code 程序，而是直接吐 Qwen 原生 `<tool_call><function=web_search>…` 或写错调用语法；
 * 这里从 `interface ToolArgsMap` / `declare const tools` 提取顶层工具白名单，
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
      const hasMarker = text.includes('## Writing code for run_code') || text.includes('interface ToolArgsMap') || /declare\s+const\s+tools\s*:/.test(text)
      if (!hasMarker) continue
      sawSdk = true
      for (const n of extractBraceBlockMembers(text, /interface\s+ToolArgsMap\s*\{/g)) names.add(n)
      for (const n of extractBraceBlockMembers(text, /(?:declare\s+const\s+tools\s*:\s*|interface\s+Tools\s*)\{/g)) names.add(n)
    }
  }
  return sawSdk && names.size ? names : null
}

function parseQwenParamValue(raw) {
  const t = String(raw == null ? '' : raw).trim()
  if (!t) return ''
  try { return JSON.parse(t) } catch { return t }
}

function stripToolsPrefix(name) {
  const s = String(name || '').trim()
  return s.replace(/^(?:tools|tool)\./, '')
}

function stripOuterCodeFence(code) {
  const s = String(code == null ? '' : code).trim()
  const m = /^```(?:[A-Za-z0-9_-]+)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(s)
  return m ? m[1].trim() : s
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function toolsAccessExpr(name) {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`
}

/**
 * 修复 Qwen4 在 DSH PTC `run_code` 代码里常见的几类错误：
 * 1. 剥离外层 Markdown 代码围栏（```ts ... ```）
 * 2. 改写幻觉包装调用：tools.call("web_search", args) / call_tool("web_search", args) → tools.web_search(args)
 * 3. 为漏写 `tools.` 前缀的已知 SDK 工具补上 `tools.`（不碰已有前缀、声明语句或属性键）
 * 4. 为单条直接调用补上缺失的 `await` 与 `return`，避免执行返回 undefined
 */
export function repairPtcCode(rawCode, allowedNames) {
  let code = stripOuterCodeFence(rawCode)
  if (!code) return code
  const allowed = allowedNames instanceof Set ? allowedNames : new Set(allowedNames || [])

  if (allowed.size) {
    // 改写 tools.call("name", args) / call_tool("name", args)
    code = code.replace(/\b(?:tools\.call|call_tool|callTool|invoke_tool)\s*\(\s*["']([A-Za-z_$][\w$-]*)["']\s*(?:,\s*)?/g, (full, fn) => {
      const clean = stripToolsPrefix(fn)
      return allowed.has(clean) ? `${toolsAccessExpr(clean)}(` : full
    })
    // 改写漏写 tools. 前缀的裸调用：web_search({...}) → tools.web_search({...})
    const sorted = [...allowed].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)).sort((a, b) => b.length - a.length)
    if (sorted.length) {
      const pat = new RegExp(`(^|[^.\\w$])(${sorted.map(escapeRegExp).join('|')})(\\s*\\()`, 'gm')
      code = code.replace(pat, (full, pre, fn, paren, offset, whole) => {
        const lineStart = whole.lastIndexOf('\n', offset) + 1
        const before = whole.slice(lineStart, offset + pre.length)
        if (/(?:function|async\s+function|const|let|var|class)\s+$/.test(before)) return full
        if (/['"`]\s*$/.test(before)) return full
        return `${pre}${toolsAccessExpr(fn)}${paren}`
      })
    }
  }

  // 补齐语句开头 / 赋值右侧 / return 后漏写的 await（排除 Promise.all 等并发数组）
  code = code.replace(/(^|[;{\n]\s*|\breturn\s+|=\s*)(?!await\b)(tools(?:\.[A-Za-z_$][\w$]*|\[["'][^"']+["']\])\s*\()/gm, '$1await $2')

  // 如果整段代码没有任何 return，且本身是单条 await tools.xxx(...) 调用，自动补 return
  if (!/\breturn\b/.test(code)) {
    const trimmed = code.trim()
    if (/^await\s+tools(?:\.[A-Za-z_$][\w$]*|\[["'][^"']+["']\])\s*\([\s\S]*\);?$/.test(trimmed)) {
      code = `return ${trimmed.endsWith(';') ? trimmed : trimmed + ';'}`
    }
  }
  return code
}

/**
 * 归一化/修复 PTC 模式下上游已解析出的结构化 tool_call：
 * - 若模型直接调了白名单里的 SDK 工具（如 web_search），包装成标准 run_code
 * - 若模型调了 run_code 但参数键写错（script/program/source）、缺 description 或 code 有常见语法失误，就地修复
 */
export function normalizePtcToolCall(tc, allowedNames) {
  if (!tc || typeof tc !== 'object') return tc
  const allowed = allowedNames instanceof Set ? allowedNames : new Set(allowedNames || [])
  const rawName = String(tc.name || '').trim()
  const cleanName = stripToolsPrefix(rawName)
  const rawArgs = typeof tc.arguments === 'string' ? tc.arguments.trim() : ''
  let parsedArgs = null
  if (rawArgs) {
    try {
      const j = JSON.parse(rawArgs)
      if (j && typeof j === 'object' && !Array.isArray(j)) parsedArgs = j
    } catch { /* 非 JSON 下面按字符串兜底 */ }
  } else {
    parsedArgs = {}
  }

  if (cleanName === 'run_code') {
    let code = ''
    let description = ''
    let timeoutMs
    if (parsedArgs) {
      const codeVal = parsedArgs.code ?? parsedArgs.script ?? parsedArgs.program ?? parsedArgs.source ?? parsedArgs.javascript ?? parsedArgs.js ?? parsedArgs.ts ?? parsedArgs.typescript ?? parsedArgs.command
      if (typeof codeVal === 'string') code = codeVal
      if (typeof parsedArgs.description === 'string' && parsedArgs.description.trim()) description = parsedArgs.description.trim()
      if (typeof parsedArgs.timeoutMs === 'number' && Number.isFinite(parsedArgs.timeoutMs)) timeoutMs = parsedArgs.timeoutMs
    } else if (rawArgs && !rawArgs.startsWith('{')) {
      code = rawArgs
    }
    if (!code) return tc
    const fixedCode = repairPtcCode(code, allowed)
    const outArgs = { code: fixedCode, description: description || '执行模型生成的程序' }
    if (timeoutMs !== undefined) outArgs.timeoutMs = timeoutMs
    return { ...tc, name: 'run_code', arguments: JSON.stringify(outArgs) }
  }

  if (cleanName && allowed.has(cleanName) && parsedArgs) {
    for (const fk of PTC_FORBIDDEN_KEYS) {
      if (Object.hasOwn(parsedArgs, fk)) return tc
    }
    const synth = buildPtcRunCodeCall([{ name: cleanName, args: parsedArgs }], allowed)
    return { id: tc.id || synth.id, name: 'run_code', arguments: synth.arguments }
  }
  return tc
}

const PTC_SYSTEM_HINT = [
  '[PTC 调用规范]',
  '当前会话仅注册了唯一工具 `run_code`。严禁直接输出 `<tool_call><function=其他工具名>` 或在正文里贴代码块代替工具调用。',
  '调用任何 SDK 工具时必须调用 `run_code`，参数为 JSON `{"code": "...", "description": "简短说明"}`；',
  '`code` 必须是纯 JavaScript/TypeScript（不要包裹 ``` 代码围栏），通过 `await tools.<工具名>({...})` 调用并用 `return` 返回结果。',
].join('\n')

function injectPtcSystemHint(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m && m.role === 'system' && typeof m.content === 'string') {
      if (m.content.includes('[PTC 调用规范]')) return messages
      const copy = messages.slice()
      copy[i] = { ...m, content: `${m.content}\n\n${PTC_SYSTEM_HINT}` }
      return copy
    }
  }
  return [{ role: 'system', content: PTC_SYSTEM_HINT }, ...messages]
}

function parseSingleQwenCallInner(inner, allowed) {
  const trimmed = String(inner || '').trim()
  if (!trimmed) return null
  let name = ''
  let args = null
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed)
      name = stripToolsPrefix(j.name || (j.function && j.function.name) || '')
      let a = j.arguments != null ? j.arguments : (j.parameters != null ? j.parameters : (j.function ? j.function.arguments : {}))
      if (typeof a === 'string') a = JSON.parse(a)
      args = a == null ? {} : a
      if (args && typeof args === 'object' && !Array.isArray(args)) {
        for (const fk of PTC_FORBIDDEN_KEYS) {
          if (Object.hasOwn(args, fk)) return null
        }
      }
    } catch { return null }
  } else {
    const fn = /<\s*function\s*=\s*["']?([A-Za-z_$][\w$.-]*)["']?\s*>/.exec(trimmed)
      || /<\s*function\s+name\s*=\s*["']([^"']+)["'][^>]*>/.exec(trimmed)
    if (!fn) return null
    name = stripToolsPrefix(fn[1])
    args = {}
    const body = trimmed.slice(fn.index + fn[0].length)
    const bodyNoClose = body.replace(/<\s*\/\s*function\s*>\s*$/i, '').trim()
    if (bodyNoClose.startsWith('{') && bodyNoClose.endsWith('}')) {
      try {
        const j = JSON.parse(bodyNoClose)
        if (!j || typeof j !== 'object' || Array.isArray(j)) return null
        for (const fk of PTC_FORBIDDEN_KEYS) {
          if (Object.hasOwn(j, fk)) return null
        }
        args = j
      } catch { return null }
    } else {
      const paramRe = /<\s*parameter\s*(?:=\s*["']?([A-Za-z_$][\w$-]*)["']?|name\s*=\s*["']([^"']+)["'])\s*>([\s\S]*?)<\s*\/\s*parameter\s*>/gi
      let pm
      while ((pm = paramRe.exec(body))) {
        const key = pm[1] || pm[2]
        if (!key || PTC_FORBIDDEN_KEYS.has(key)) return null
        Object.defineProperty(args, key, {
          value: parseQwenParamValue(pm[3]),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      const leftover = body.replace(paramRe, '').replace(/<\s*\/\s*function\s*>/gi, '').trim()
      if (leftover) return null
    }
  }
  if (!name || !/^[A-Za-z_$][\w$-]*$/.test(name)) return null
  if (name !== 'run_code' && !allowed.has(name)) return null
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  return { name, args }
}

/**
 * 解析 Qwen 原生工具调用文本（XML / JSON / 缺闭合标签 / 裸 <function=...> / 围栏内 tools.xxx 调用），
 * 并要求每个函数名都在白名单里。
 * 返回 `{ calls, restText }`；格式不对/混入未声明工具则返回 null（调用方按原文显示，不吞答案）。
 */
export function parseQwenToolCallContent(raw, allowedNames) {
  const src = String(raw == null ? '' : raw)
  const allowed = allowedNames instanceof Set ? allowedNames : new Set(allowedNames || [])
  const calls = []
  let restText = ''
  let last = 0
  let matched = false

  // 1. 标准或变体 <tool_call>...</tool_call> / <|tool_call|>...<|/tool_call|>
  if (/<\s*\|?\s*tool_call\b/i.test(src)) {
    const blockRe = /<\s*\|?\s*tool_call\b[^>]*>([\s\S]*?)(?:<\s*\/\s*\|?\s*tool_call\s*\|?\s*>|$)/gi
    let m
    while ((m = blockRe.exec(src))) {
      matched = true
      restText += src.slice(last, m.index)
      last = m.index + m[0].length
      const parsed = parseSingleQwenCallInner(m[1], allowed)
      if (!parsed) return null
      calls.push(parsed)
    }
    if (!matched || !calls.length) return null
    restText += src.slice(last)
    if (/<\s*\|?\s*tool_call\b/i.test(restText)) return null
    return { calls, restText }
  }

  // 2. 省略外层 <tool_call> 的裸 <function=name>...</function>
  if (/<\s*function\s*(?:=|name\s*=)/i.test(src)) {
    const bareRe = /<\s*function\s*(?:=\s*["']?[A-Za-z_$][\w$.-]*["']?|name\s*=\s*["'][^"']+["'][^>]*)>[\s\S]*?<\s*\/\s*function\s*>/gi
    let m
    while ((m = bareRe.exec(src))) {
      matched = true
      restText += src.slice(last, m.index)
      last = m.index + m[0].length
      const parsed = parseSingleQwenCallInner(m[0], allowed)
      if (!parsed) return null
      calls.push(parsed)
    }
    if (!matched || !calls.length) return null
    restText += src.slice(last)
    if (/<\s*function\s*(?:=|name\s*=)/i.test(restText)) return null
    return { calls, restText }
  }

  // 3. 兜底：模型把 PTC 程序直接贴成 ```ts/js 代码块（且显式调用了白名单 tools.<name>）
  if (allowed.size && /```(?:ts|typescript|js|javascript)?\s*\r?\n/i.test(src)) {
    const fenceRe = /```(?:ts|typescript|js|javascript)?\s*\r?\n([\s\S]*?)\r?\n```/gi
    const blocks = []
    let m
    while ((m = fenceRe.exec(src))) {
      blocks.push({ index: m.index, len: m[0].length, code: m[1].trim() })
    }
    if (blocks.length === 1) {
      const b = blocks[0]
      const rest = (src.slice(0, b.index) + src.slice(b.index + b.len)).trim()
      const toolRefs = [...b.code.matchAll(/\btools(?:\.([A-Za-z_$][\w$]*)|\s*\[\s*["']([A-Za-z_$][\w$-]*)["']\s*\])\s*\(/g)]
        .map((hit) => hit[1] || hit[2])
      if (rest.length <= 120 && toolRefs.length > 0 && toolRefs.every((n) => allowed.has(n))) {
        return {
          calls: [{ name: 'run_code', args: { code: repairPtcCode(b.code, allowed), description: '调用 ' + [...new Set(toolRefs)].join('、') + ' 获取所需信息' } }],
          restText: rest,
        }
      }
    }
  }

  return null
}

/** 把解析出的原生工具调用包装成一个 DSH PTC 的 run_code 工具调用 */
export function buildPtcRunCodeCall(calls, allowedNames) {
  const id = 'call_ptc_' + randomUUID().replace(/-/g, '').slice(0, 24)
  if (calls.length === 1 && calls[0].name === 'run_code') {
    const a = calls[0].args || {}
    const rawCode = a.code ?? a.script ?? a.program ?? a.source ?? a.javascript ?? a.js ?? a.ts
    if (typeof rawCode === 'string' && rawCode.trim()) {
      const fixed = repairPtcCode(rawCode, allowedNames)
      const args = { code: fixed, description: typeof a.description === 'string' && a.description.trim() ? a.description.trim() : '执行模型生成的程序' }
      if (typeof a.timeoutMs === 'number') args.timeoutMs = a.timeoutMs
      return { id, name: 'run_code', arguments: JSON.stringify(args) }
    }
  }
  const invoke = (c) => 'await tools[' + JSON.stringify(c.name) + '](' + JSON.stringify(c.args) + ')'
  const code = calls.length === 1
    ? 'return ' + invoke(calls[0]) + ';'
    : 'const results = [];\n' + calls.map((c) => 'results.push(' + invoke(c) + ');').join('\n') + '\nreturn results;'
  const unique = [...new Set(calls.map((c) => c.name))]
  const description = '调用 ' + unique.join('、') + ' 获取所需信息'
  return { id, name: 'run_code', arguments: JSON.stringify({ code, description }) }
}
/**
 * 方案 A（2026-12-23）：DSH 的 reasoningEffort（adapter 自己声明的档位）→ 请求级思考开关。
 *
 * - 只有模型带了 `reasoning` 元数据（providerModels 按槽位生成）才生效；
 *   非 llama.cpp 槽位 / think:false 槽位没有这个字段 → 返回 undefined，请求体不带开关
 *   （由代理的既有默认规则或 Strata 自身预设决定）。
 * - 档位：`off` → enable_thinking:false；`on` → enable_thinking:true；
 *   调用方没传时用声明的 defaultEffort（槽位 think=true → 'on'）。
 * - 未知档位不臆造语义：回落 defaultEffort，再不行就不发（交给代理默认）。
 */
export function enableThinkingFor(model, reasoningEffort) {
  const meta = model && model.reasoning
  if (!meta) return undefined
  const pick = (id) => (id === 'off' ? false : id === 'on' ? true : undefined)
  const requested = typeof reasoningEffort === 'string' && reasoningEffort.trim() ? reasoningEffort.trim() : undefined
  const direct = pick(requested)
  if (direct !== undefined) return direct
  return pick(meta.defaultEffort)
}

/** 拷贝 reasoning 元数据（不让宿主拿到 adapter 内部模型的引用） */
function reasoningInfo(meta) {
  if (!meta || !Array.isArray(meta.efforts)) return undefined
  const efforts = meta.efforts.map((e) => ({ id: e.id, name: e.name, ...(e.description === undefined ? {} : { description: e.description }) }))
  return { efforts, ...(meta.defaultEffort === undefined ? {} : { defaultEffort: meta.defaultEffort }) }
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
    const reasoning = reasoningInfo(m.reasoning)
    return {
      provider,
      id,
      name: m.name || id,
      inputModalities: ['text'],
      context: { contextWindow: m.contextWindow || 8192 },
      ...(reasoning ? { reasoning } : {})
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
      const isPtcRequest = Array.isArray(options.tools) && options.tools.some((t) => t && t.name === 'run_code')
      const ptcAllowed = isPtcRequest ? ptcToolNamesFromMessages(messages) : null
      const ptcBridge = !!(ptcAllowed && ptcAllowed.size)
      const reqMessages = ptcBridge ? injectPtcSystemHint(messages) : messages
      const body = {
        model: modelId,
        messages: reqMessages,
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
      /**
       * 方案 A（2026-12-23）：reasoningEffort → chat_template_kwargs.enable_thinking。
       *
       * 放在 extraBody 之后合并：DSH 会话里用户选的思考档位（或声明的默认档）优先于
       * 槽位静态 extraBody；其它 chat_template_kwargs 键原样保留。
       *
       * 为什么必须显式发：插件代理 `_forward` 对「调用方没表态」的非 Strata 槽位默认注入
       * enable_thinking:false（1.9.38 防小模型空回答；1.9.129 只豁免 Strata）。
       * 过去 adapter 在 think=true 时什么都不发，Qwen4 的思考就被代理默认关掉了 ——
       * 现在只要请求里带了 enable_thinking（true 或 false），代理就走「尊重调用方」分支。
       * Strata 槽位没有 reasoning 元数据 → 不发该字段，继续保持 1.9.129 的放行语义。
       */
      const enableThinking = enableThinkingFor(m, options.reasoningEffort)
      if (enableThinking !== undefined) {
        const kw = body.chat_template_kwargs && typeof body.chat_template_kwargs === 'object'
          ? body.chat_template_kwargs
          : {}
        body.chat_template_kwargs = { ...kw, enable_thinking: enableThinking }
      }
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

      /**
       * 1.9.130+：DSH PTC 兼容桥已在发包前识别（isPtcRequest / ptcAllowed / ptcBridge）：
       * 1) 发包前注入精简的 PTC 调用规范提示，降低 Qwen4 写错工具调用的概率；
       * 2) 正文里的 Qwen 原生 <tool_call> / <function=...> / 围栏 tools.xxx 代码块自动桥接为 run_code；
       * 3) 上游已解析出的结构化 tool_calls（直调 SDK 工具名或 run_code 参数/代码写错）自动归一化与修复。
       */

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
        let nextBlockIndex = 0
        const reasoningText = structuredReasoningOf(msg)
        const contentText = typeof msg.content === 'string' ? msg.content : ''
        let ptcBridgedCount = 0
        const segments = reasoningText
          ? [
              { type: 'reasoning', text: reasoningText },
              ...(contentText ? [{ type: 'text', text: contentText }] : []),
            ]
          : splitThinkContent(contentText)
        for (const seg of segments) {
          if (!seg.text) continue
          const index = nextBlockIndex++
          if (seg.type === 'reasoning') {
            yield { type: 'block-start', index, blockType: 'reasoning' }
            yield { type: 'reasoning-delta', index, text: seg.text }
            yield { type: 'block-end', index, block: { type: 'reasoning', text: seg.text } }
          } else {
            if (ptcBridge) {
              const parsedPtc = parseQwenToolCallContent(seg.text, ptcAllowed)
              const directRunCode = parsedPtc && parsedPtc.calls.some((c) => c.name === 'run_code')
              const rcArgs = parsedPtc && parsedPtc.calls[0] && parsedPtc.calls[0].args
              const hasRunCodeBody = rcArgs && typeof (rcArgs.code ?? rcArgs.script ?? rcArgs.program ?? rcArgs.source ?? rcArgs.javascript ?? rcArgs.js ?? rcArgs.ts) === 'string'
              const usablePtc = parsedPtc && (!directRunCode || (parsedPtc.calls.length === 1 && hasRunCodeBody))
              if (usablePtc) {
                if (parsedPtc.restText && parsedPtc.restText.trim()) {
                  yield { type: 'block-start', index, blockType: 'text' }
                  yield { type: 'text-delta', index, text: parsedPtc.restText }
                  yield { type: 'block-end', index, block: { type: 'text', text: parsedPtc.restText } }
                }
                const synth = buildPtcRunCodeCall(parsedPtc.calls, ptcAllowed)
                const tcIdx = (parsedPtc.restText && parsedPtc.restText.trim()) ? nextBlockIndex++ : index
                yield { type: 'block-start', index: tcIdx, blockType: 'tool-call' }
                yield { type: 'tool-call-delta', index: tcIdx, id: synth.id, name: synth.name, argumentsDelta: synth.arguments }
                yield { type: 'block-end', index: tcIdx, block: { type: 'tool-call', id: synth.id, name: synth.name, arguments: synth.arguments } }
                ptcBridgedCount += 1
                continue
              }
            }
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text: seg.text }
            yield { type: 'block-end', index, block: { type: 'text', text: seg.text } }
          }
        }
        const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
        let badToolArgs = false
        for (let i = 0; i < calls.length; i += 1) {
          const tc = calls[i] || {}
          const fn = tc.function || {}
          let id = String(tc.id || ('call_' + i))
          let name = String(fn.name || '')
          let args = ''
          if (typeof fn.arguments === 'string') args = fn.arguments
          else if (fn.arguments == null) args = '{}'
          else { try { args = JSON.stringify(fn.arguments) } catch { args = '' } }
          if (isPtcRequest) {
            const norm = normalizePtcToolCall({ id, name, arguments: args }, ptcAllowed)
            id = norm.id
            name = norm.name
            args = norm.arguments
          }
          const valid = validToolArguments(args)
          if (!valid) badToolArgs = true
          const index = nextBlockIndex++
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          if (valid) {
            yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args || '{}' } }
          }
        }
        yield { type: 'usage', usage: usageOf(data?.usage) }
        if (badToolArgs) {
          yield { type: 'finish', reason: { kind: 'error' } }
          return
        }
        const finishReason = ptcBridgedCount ? 'tool_calls' : (choice.finish_reason || (calls.length ? 'tool_calls' : undefined))
        yield { type: 'finish', reason: mapFinish(finishReason) }
        return
      }

      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let nextBlockIndex = 0
      let openBlock = null // { type: 'reasoning' | 'text', index: number, text: string }
      let sawStructuredReasoning = false
      let thinkMode = false
      let thinkHeld = ''
      let afterThinkTrim = false
      let emittedNonWsText = false
      let emittedTextChars = 0
      let usage = null
      let finish = null
      let streamDone = false
      const toolCalls = []
      const PTC_MARKERS = ['<tool_call', '<|tool_call', '<function=', '```']
      const PTC_NON_JS_FENCES = new Set([
        'py', 'python', 'bash', 'sh', 'zsh', 'shell', 'console', 'json', 'jsonc', 'yaml', 'yml',
        'toml', 'ini', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'sql', 'md', 'markdown',
        'txt', 'text', 'diff', 'patch', 'c', 'cpp', 'cc', 'h', 'hpp', 'rust', 'rs', 'go', 'java',
        'kt', 'swift', 'rb', 'php', 'ps1', 'powershell', 'pwsh', 'bat', 'cmd', 'mermaid', 'csv',
      ])
      let ptcHeld = ''
      let ptcCapture = null
      let ptcCaptureIsFence = false
      const ptcBridgedCalls = []

      /**
       * 按到达顺序分配连续 0-based 块索引（与 dsh-llm-deepseek/src/translate.ts 一致）：
       * 切换块类型（如 reasoning → text 或 → tool-call）时立即先发 block-end 关闭上一个块，
       * 避免出现稀疏数组空洞、块顺序颠倒或 reasoning 的 block-end 拖到流末尾才发。
       */
      const closeOpenBlock = function* () {
        if (!openBlock) return
        const b = openBlock
        openBlock = null
        yield { type: 'block-end', index: b.index, block: { type: b.type, text: b.text } }
      }

      const emitReasoningChunk = function* (chunk) {
        if (!chunk) return
        if (!openBlock || openBlock.type !== 'reasoning') {
          yield* closeOpenBlock()
          const index = nextBlockIndex++
          openBlock = { type: 'reasoning', index, text: '' }
          yield { type: 'block-start', index, blockType: 'reasoning' }
        }
        openBlock.text += chunk
        yield { type: 'reasoning-delta', index: openBlock.index, text: chunk }
      }

      const emitTextChunk = function* (chunk) {
        if (!chunk) return
        const trimmed = String(chunk).trim()
        if (trimmed !== '') {
          emittedNonWsText = true
          emittedTextChars += trimmed.length
        }
        if (!openBlock || openBlock.type !== 'text') {
          yield* closeOpenBlock()
          const index = nextBlockIndex++
          openBlock = { type: 'text', index, text: '' }
          yield { type: 'block-start', index, blockType: 'text' }
        }
        openBlock.text += chunk
        yield { type: 'text-delta', index: openBlock.index, text: chunk }
      }

      const appendContentForPtc = function* (delta) {
        if (!delta) return
        if (!ptcBridge) { yield* emitTextChunk(delta); return }
        if (ptcCapture !== null) {
          ptcCapture += delta
          if (ptcCaptureIsFence) {
            const nl = ptcCapture.indexOf('\n')
            if (nl >= 0) {
              const lang = ptcCapture.slice(3, nl).trim().toLowerCase().split(/\s+/)[0] || ''
              if (lang && PTC_NON_JS_FENCES.has(lang)) {
                const flushed = ptcCapture
                ptcCapture = null
                ptcCaptureIsFence = false
                yield* emitTextChunk(flushed)
                return
              }
              const closeIdx = ptcCapture.indexOf('\n```', nl)
              if (closeIdx >= 0) {
                const body = ptcCapture.slice(nl + 1, closeIdx)
                if (!/\btools(?:\.[A-Za-z_$][\w$]*|\s*\[)/.test(body)) {
                  const flushed = ptcCapture
                  ptcCapture = null
                  ptcCaptureIsFence = false
                  yield* emitTextChunk(flushed)
                }
              }
            }
          }
          return
        }
        ptcHeld += delta
        const lower = ptcHeld.toLowerCase()
        let earliest = -1
        let matchedMarker = ''
        for (const marker of PTC_MARKERS) {
          const idx = lower.indexOf(marker)
          if (idx >= 0 && (earliest < 0 || idx < earliest)) {
            earliest = idx
            matchedMarker = marker
          }
        }
        if (earliest >= 0) {
          const before = ptcHeld.slice(0, earliest)
          if (matchedMarker === '```' && (emittedTextChars + before.trim().length) > 120) {
            // 正文已超过 120 字，普通 Markdown 代码块不可能是纯 PTC 调用，立即流式放出
            const flushed = ptcHeld.slice(0, earliest + 3)
            ptcHeld = ptcHeld.slice(earliest + 3)
            yield* emitTextChunk(flushed)
            if (ptcHeld) yield* appendContentForPtc('')
            return
          }
          ptcCapture = ptcHeld.slice(earliest)
          ptcCaptureIsFence = matchedMarker === '```'
          ptcHeld = ''
          // 开头的换行/空白不单独生成一个空正文块
          if (before && before.trim()) yield* emitTextChunk(before)
          return
        }
        // 只扣住可能是 PTC 触发标签前缀的尾部，其它正文立即流式发出
        let keep = 0
        for (const marker of PTC_MARKERS) {
          const ov = tagPrefixOverlap(lower, marker)
          if (ov > keep) keep = ov
        }
        const flush = ptcHeld.slice(0, ptcHeld.length - keep)
        ptcHeld = keep ? ptcHeld.slice(-keep) : ''
        if (flush) yield* emitTextChunk(flush)
      }

      /** 流式 `<think>...</think>` 兜底解析（位于 PTC 桥上游，防止思考内 `<tool_call>` 被误桥接） */
      const appendContent = function* (delta) {
        if (!delta) return
        if (sawStructuredReasoning) { yield* appendContentForPtc(delta); return }
        thinkHeld += delta
        while (thinkHeld) {
          if (thinkMode) {
            const closeAt = thinkHeld.indexOf(THINK_CLOSE)
            if (closeAt >= 0) {
              const inner = thinkHeld.slice(0, closeAt)
              thinkHeld = thinkHeld.slice(closeAt + THINK_CLOSE.length)
              thinkMode = false
              afterThinkTrim = true
              if (inner) yield* emitReasoningChunk(inner)
              continue
            }
            const keep = tagPrefixOverlap(thinkHeld, THINK_CLOSE)
            const flush = thinkHeld.slice(0, thinkHeld.length - keep)
            thinkHeld = keep ? thinkHeld.slice(-keep) : ''
            if (flush) yield* emitReasoningChunk(flush)
            break
          }
          if (afterThinkTrim) {
            const trimmed = thinkHeld.replace(/^\s+/, '')
            if (!trimmed) { thinkHeld = ''; break }
            thinkHeld = trimmed
            afterThinkTrim = false
          }
          const openAt = thinkHeld.indexOf(THINK_OPEN)
          if (openAt >= 0) {
            const before = thinkHeld.slice(0, openAt)
            if (emittedNonWsText || before.trim() !== '') {
              const literal = thinkHeld.slice(0, openAt + THINK_OPEN.length)
              thinkHeld = thinkHeld.slice(openAt + THINK_OPEN.length)
              yield* appendContentForPtc(literal)
              continue
            }
            thinkHeld = thinkHeld.slice(openAt + THINK_OPEN.length)
            thinkMode = true
            if (before && (nextBlockIndex > 0 || openBlock || before.trim() !== '')) yield* appendContentForPtc(before)
            continue
          }
          const keep = tagPrefixOverlap(thinkHeld, THINK_OPEN)
          const flush = thinkHeld.slice(0, thinkHeld.length - keep)
          thinkHeld = keep ? thinkHeld.slice(-keep) : ''
          if (flush) yield* appendContentForPtc(flush)
          break
        }
      }

      const handle = function* (line) {
        let t = line.trim()
        if (!t || t.charAt(0) === ':') return
        if (t.startsWith('data:')) t = t.slice(5).trim()
        if (t === '[DONE]') { streamDone = true; return }
        if (!t) return
        let obj
        try { obj = JSON.parse(t) } catch { return }
        if (obj && obj.error) {
          const emsg = typeof obj.error === 'string'
            ? obj.error
            : (obj.error.message || JSON.stringify(obj.error))
          throw new Error(`upstream stream error: ${emsg}`)
        }
        if (obj.usage) usage = obj.usage
        const c = obj.choices && obj.choices[0]
        if (!c) return
        const d = c.delta || {}
        const rDelta = structuredReasoningOf(d)
        if (rDelta) {
          if (!sawStructuredReasoning) {
            // 若先前的 `<think>` 扣留缓冲里有内容，先冲刷出去再切结构化思维链
            sawStructuredReasoning = true
            if (thinkHeld) {
              const leftover = thinkHeld
              thinkHeld = ''
              if (thinkMode) yield* emitReasoningChunk(leftover)
              else if (!afterThinkTrim) yield* appendContentForPtc(leftover)
              thinkMode = false
              afterThinkTrim = false
            }
          }
          yield* emitReasoningChunk(rDelta)
        }
        if (d.content) {
          yield* appendContent(d.content)
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0)
              ? tc.index
              : (tc.id
                ? (() => { const hit = toolCalls.findIndex((s) => s && s.id === tc.id); return hit >= 0 ? hit : toolCalls.length })()
                : Math.max(0, toolCalls.length - 1))
            let slot = toolCalls[i]
            if (!slot) {
              slot = { id: '', name: '', arguments: '', blockIndex: -1, started: false, buffered: false }
              toolCalls[i] = slot
            }
            if (tc.id) slot.id = tc.id
            if (tc.function && tc.function.name) slot.name += tc.function.name
            const delta = (tc.function && tc.function.arguments) || ''
            if (delta) slot.arguments += delta
            if (!slot.id) slot.id = 'call_' + i
            // PTC 模式下先缓冲完整 tool_call，待收尾时做名称归一化与 run_code 代码修复后再一次性下发
            if (isPtcRequest) {
              slot.buffered = true
              continue
            }
            if (!slot.started) {
              if (thinkHeld) {
                const leftover = thinkHeld
                thinkHeld = ''
                if (thinkMode) {
                  yield* emitReasoningChunk(leftover)
                  thinkMode = false
                } else {
                  if (!afterThinkTrim) yield* appendContentForPtc(leftover)
                  afterThinkTrim = false
                }
              }
              if (ptcCapture !== null) {
                const pcap = ptcCapture
                ptcCapture = null
                yield* emitTextChunk(pcap)
              }
              if (ptcHeld) {
                const pleft = ptcHeld
                ptcHeld = ''
                yield* emitTextChunk(pleft)
              }
              yield* closeOpenBlock()
              slot.started = true
              slot.blockIndex = nextBlockIndex++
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

        // 冲刷 `<think>` 标签跨 chunk 扣留的尾部
        if (thinkHeld) {
          const held = thinkHeld
          thinkHeld = ''
          if (thinkMode) yield* emitReasoningChunk(held)
          else if (!afterThinkTrim) yield* appendContentForPtc(held)
        }

        /** 1.9.130：PTC 桥收尾 —— 把拦截到的 Qwen 原生调用转成 run_code tool-call 块 */
        if (ptcBridge) {
          if (ptcCapture !== null) {
            const rawCapture = ptcCapture
            ptcCapture = null
            const parsed = parseQwenToolCallContent(rawCapture, ptcAllowed)
            const directRunCode = parsed && parsed.calls.some((c) => c.name === 'run_code')
            const rcArgs = parsed && parsed.calls[0] && parsed.calls[0].args
            const hasRunCodeBody = rcArgs && typeof (rcArgs.code ?? rcArgs.script ?? rcArgs.program ?? rcArgs.source ?? rcArgs.javascript ?? rcArgs.js ?? rcArgs.ts) === 'string'
            const usable = parsed && (!directRunCode || (parsed.calls.length === 1 && hasRunCodeBody))
            if (usable) {
              if (parsed.restText && parsed.restText.trim()) yield* emitTextChunk(parsed.restText)
              yield* closeOpenBlock()
              const synth = buildPtcRunCodeCall(parsed.calls, ptcAllowed)
              const bi = nextBlockIndex++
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

        yield* closeOpenBlock()
        /**
         * 第五轮 R5-ADP-03：上游未发 finish_reason / [DONE] 就结束（截断）时不能按完整成功收尾。
         * 旧实现仍发 block-end（半截 tool_call arguments 成成品）并 finish=stop。
         * 现在：缺完成标记或 tool_call 参数不是合法 JSON → 不把工具调用作为已完成块下发，
         * finish 统一为 error，让 DSH 知道本轮输出不完整，而不是静默执行/当成功回答。
         */
        const normalizedBuffered = []
        for (let i = 0; i < toolCalls.length; i += 1) {
          const slot = toolCalls[i]
          if (slot && slot.buffered) {
            const fixed = normalizePtcToolCall({ id: slot.id || ('call_' + i), name: slot.name, arguments: slot.arguments }, ptcAllowed)
            normalizedBuffered.push(fixed)
          }
        }
        const toolCallsHaveBadArgs = toolCalls.some((slot) => slot && slot.started && !validToolArguments(slot.arguments))
          || normalizedBuffered.some((tc) => !validToolArguments(tc.arguments))
        const completionSeen = !!finish || streamDone
        const truncated = !completionSeen || toolCallsHaveBadArgs
        if (!truncated) {
          for (const slot of toolCalls) {
            if (slot && slot.started) yield { type: 'block-end', index: slot.blockIndex, block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.arguments || '{}' } }
          }
          for (const tc of normalizedBuffered) {
            const bi = nextBlockIndex++
            yield { type: 'block-start', index: bi, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: bi, id: tc.id, name: tc.name, argumentsDelta: tc.arguments || '{}' }
            yield { type: 'block-end', index: bi, block: { type: 'tool-call', id: tc.id, name: tc.name, arguments: tc.arguments || '{}' } }
          }
        }
        yield { type: 'usage', usage: usageOf(usage) }
        if (truncated) {
          yield { type: 'finish', reason: { kind: 'error' } }
          return
        }
        yield { type: 'finish', reason: mapFinish((ptcBridgedCalls.length || normalizedBuffered.length) ? 'tool_calls' : finish) }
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

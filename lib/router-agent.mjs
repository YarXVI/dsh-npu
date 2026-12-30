/**
 * llama.cpp router 模式管理器（1.9.20）
 *
 * 背景：用户指出「llama 可以同时加载多个模型」。实测确认 llama.cpp 有 **router 模式**
 * （b11871 起就有，本机 b12064 / 对端 CUDA b11871 都验证过）：
 *
 *   llama-server --models-preset models.ini --models-max 4 --port N
 *   → "starting server in router mode. models will be automatically loaded on-demand"
 *
 * 它和本插件原来「一个模型一个进程一个端口」的区别：
 *
 *   |            | 旧（多进程）        | router（单进程）           |
 *   | 进程数      | 每模型一个          | 一个管全部                 |
 *   | 显存管理    | 各自独立，互相挤爆   | --models-max + LRU 卸载    |
 *   | 模型切换    | 停一个启一个         | 请求哪个加载哪个           |
 *
 * 用户明确要求「彻底改成 router」，所以 llama.cpp 系列（cuda/vulkan/rocm）全部走这里。
 *
 * **NPU 例外**：FastFlowLM 只支持 `serve <model_tag>`（一次一个模型），OGA 同理。
 * 没有目录模式可用，所以 flm / amd-hybrid 仍走原来的单进程路径。
 * 这不是偷懒，是二进制能力边界（已核 `flm --help`）。
 *
 * 关键设计：**用 --models-preset 的 INI 文件**而不是 --models-dir。
 * 原因：
 *   1. 模型可能分散在多个目录（D:\LM_Studio_Models\mods 与 D:\dsh-npu-data\mods\llamacpp），
 *      --models-dir 只能给一个目录；
 *   2. INI 能**按模型单独设参数**（ctx-size / n-gpu-layers），实测生效
 *      （`n_ctx_slot = 2048` 就是 INI 里写的 ctx-size）。
 *      这样「router 下不能独立调参」的顾虑不成立，能力甚至比旧架构更强。
 */
import fs from 'node:fs'
import path from 'node:path'
import { routerPresetFile } from './paths.mjs'
import { filterPresetForSlot } from './slot-params.mjs'

/**
 * 生成本插件的 INI 文件名（放在 dataRoot 下，不污染用户模型目录）。
 *
 * 用固定名字而不是每进程一个临时文件：方便用户在出问题时直接打开看，
 * 也避免子进程被 taskkill 后残留一堆 .ini。
 */
export function presetPath(dataRoot, backend = '') {
  const base = routerPresetFile(dataRoot || '.')
  const raw = String(backend || '').trim()
  if (!raw) return base
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '-')
  return safe ? path.join(path.dirname(base), `router-models-${safe}.ini`) : base
}

/**
 * INI 值转义。
 *
 * INI 没有标准转义，但 llama.cpp 实测对以下情况会出问题：
 *   - 值里带换行 → 破坏下一行
 *   - 值首尾空白 → 被 trim 掉，路径就错了
 * 路径里可能出现 `;`（分号在 INI 里通常是注释起点）。llama.cpp 的实现按
 * 「取 = 之后到行尾」解析，不去分号，所以分号可以原样保留；
 * 但换行必须去掉，否则一条模型配置会拆成两条。
 */
const LOOKUP_CACHE_KEYS = new Set(['lookup-cache-static', 'lookup-cache-dynamic'])

function isExistingDirectory(p) {
  const s = String(p || '').trim()
  if (!s || /^(\\\\|\/\/)/.test(s)) return false
  try { return fs.statSync(s).isDirectory() } catch { return false }
}

function iniValue(v) {
  return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim()
}

/**
 * 模型段名（= router 对外暴露的 model id）。
 *
 * 为什么不用文件名当段名：同一目录下不同后端可能有同名文件
 * （Qwen2.5-1.5B 的 cuda 版和 vulkan 版指向同一个 gguf），
 * 段名冲突会让后一个覆盖前一个。所以优先用槽位配置的 alias，
 * 保证「一个槽位 = 一个唯一 model id」。
 *
 * INI 段名不能含 `]`（会提前结束段），也不能跨行，这里做最小消毒。
 */
export function presetSectionName(slot, fallbackIndex) {
  const raw = String((slot && (slot.alias || slot.name || slot.id)) || '').trim()
  const cleaned = raw.replace(/[\[\]\r\n]+/g, ' ').trim()
  return cleaned || `model-${fallbackIndex}`
}

/**
 * llama.cpp 短选项 → INI 规范长名（**1.9.44 修 C-2**）。
 *
 * 为什么必须映射：
 *   插件自己的默认槽位参数全是短选项
 *   （`lib/backend-service.mjs` 的 `buildSlotArgs()`：
 *    `['-m','{model}','--port','{port}','--host','127.0.0.1','-c','8192','-ngl','all',...]`），
 *   而 INI 透传旧逻辑只认 `--` 开头的参数，
 *   `else if (/^-/.test(str)) continue` 把短选项**直接丢掉**。
 *
 * 实测后果：
 *   `-ngl all` 被吞 → router 加载的模型丢 GPU 层数配置，
 *   用户写的 `-ngl 0`（显式要求纯 CPU）同样失效，配置形同虚设。
 *
 * 只登记「llama.cpp INI 里确实有意义」的短名，映射不到的不猜、不丢，
 * 由调用方决定告警（见 buildPresetIni 的 unknownShort 收集）。
 */
export const SHORT_OPTION_MAP = Object.freeze({
  '-m': 'model',
  '-c': 'ctx-size',
  '-ngl': 'n-gpu-layers',
  '-fa': 'flash-attn',
  '-t': 'threads',
  '-tb': 'threads-batch',
  '-b': 'batch-size',
  '-ub': 'ubatch-size',
  '-np': 'parallel',
  '-sm': 'split-mode',
  '-ts': 'tensor-split',
  '-md': 'model-draft',
  '-amb': 'n-cpu-moe',
  '-ncmoe': 'n-cpu-moe',
  '-cmoe': 'cpu-moe',
  '-ot': 'override-tensor',
  '-cram': 'cache-ram',
  '-ngld': 'n-gpu-layers-draft',
  '-cd': 'ctx-size-draft',
  '-ctkd': 'cache-type-k-draft',
  '-ctvd': 'cache-type-v-draft',
  '-lcs': 'lookup-cache-static',
  '-lcd': 'lookup-cache-dynamic',
  '-ctk': 'cache-type-k',
  '-ctv': 'cache-type-v',
  '-mm': 'mmproj',
  '-mu': 'model-url',
  '-lv': 'verbosity',
  '-v': 'verbose',
  '-h': 'help',
})

/** 短选项是否需要带一个值（布尔开关的短名不在此列） */
const SHORT_FLAG_ONLY = Object.freeze(new Set(['-v', '-h', '-cmoe']))

/**
 * 下一个 token 是否仍是某个选项（而不是上一个选项的值）。
 * 第五轮 R5-CONFIG-02：`-1` / `-0.5` 这类**负数值**是值，不是开关；旧实现一刀切
 * `startsWith('-')`，把 `--n-predict -1` / `-t -1` 写成 `= true` 并把 -1 丢进 unknownShort。
 */
function isOptionToken(token) {
  const s = String(token == null ? '' : token)
  if (!s.startsWith('-')) return false
  if (/^-(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return false
  return true
}

/**
 * 解析一个短选项 token，返回 `{ key, inlineValue }` 或 null。
 * 支持 `-ngl` / `-ngl=all` / `-nglall` 三种写法（llama.cpp 三种都认）。
 */
function parseShortOption(token) {
  const s = String(token == null ? '' : token)
  if (!s.startsWith('-') || s.startsWith('--')) return null
  // 先精确匹配最长的短名，避免 -n 抢先匹配 -ngl
  const names = Object.keys(SHORT_OPTION_MAP).sort((a, b) => b.length - a.length)
  for (const short of names) {
    if (s === short) return { key: SHORT_OPTION_MAP[short], short, inlineValue: null, flagOnly: SHORT_FLAG_ONLY.has(short) }
    if (s.startsWith(short + '=')) return { key: SHORT_OPTION_MAP[short], short, inlineValue: s.slice(short.length + 1), flagOnly: false }
    if (s.startsWith(short) && s.length > short.length) {
      if (SHORT_FLAG_ONLY.has(short)) continue
      const rest = s.slice(short.length)
      // `-nglall` / `-t8` / `-c16384` 这类粘连写法：仅认数字值或 `-ngl` 的 all/auto/数字，
      // 避免把 `-hf` / `-cnv` / `-mlock` / `-temp` 等未知短选项误拆成已映射键。
      const okGlued = /^-?\d/.test(rest) || (short === '-ngl' && /^(?:all|auto|\d+)$/i.test(rest))
      if (!okGlued) continue
      return { key: SHORT_OPTION_MAP[short], short, inlineValue: rest, flagOnly: false }
    }
  }
  return null
}

/**
 * 从槽位数组生成 INI 文本。
 *
 * @param {Array<{id:string, model:string, alias?:string, name?:string, contextWindow?:number, extraArgs?:string[], preset?:object}>} slots
 * @returns {{ text:string, sections:Array<{slotId:string, section:string}>, unknownShort:string[] }}
 *   `unknownShort`：映射不到 INI 长名的短选项（1.9.44 新增）。
 *   调用方应把它写进日志，避免「用户配了参数但完全不生效」这种静默失败。
 */
export function buildPresetIni(slots) {
  const lines = [
    '; 由 dsh-npu 自动生成，请勿手工编辑（改了会在下次启动时被覆盖）',
    '; 每个 [段] 是一个可通过 API 的 model 字段调用的模型。',
    '; 参考：llama-server --models-preset <此文件>',
    '',
  ]
  const sections = []
  const unknownShort = []
  const used = new Map()
  let index = 0
  for (const s of slots || []) {
    if (!s || !s.model) continue
    if (s.enabled === false) continue
    index += 1
    let name = presetSectionName(s, index)
    /**
     * 去重：同名槽位加后缀，绝不能丢模型。
     * 第六轮 R6-LEAD-05：旧实现只给后出现的重名递增后缀，不与已有别名交叉检查 ——
     * 例如 alias 依次为 `same`、`same#2`、`same` 时，第三个仍生成 `same#2`，
     * 与第二个槽位撞段名并覆盖；现在循环探测首个真正未占用的后缀。
     */
    const baseName = name
    let suffix = 1
    while (used.has(name.toLowerCase())) {
      suffix += 1
      name = baseName + '#' + suffix
    }
    used.set(name.toLowerCase(), 1)
    lines.push(`[${name}]`)
    lines.push(`model = ${iniValue(s.model)}`)
    /**
     * 1.9.39：多模态模型的视觉投影文件。
     *
     * llama.cpp 加载多模态模型必须带 `--mmproj <path>`（INI 里写
     * `mmproj = <path>`）。缺了它，轻则无法处理图像，重则整个模型
     * 加载失败——对端的 LFM3-Omni-2B 就是这样：
     *
     *     500 {"error":{"message":"model name=vision failed to load"}}
     *
     * 而 mmproj 文件（906 MB）就躺在同一个目录里，完好无损。
     * 插件此前从来没把它传下去（全代码库只有两处提到 mmproj，
     * 且都是「扫描时跳过」），所以这行是补齐缺失的能力。
     */
    /**
     * 同一段里**同一个 key 只写一次**，且**后写覆盖先写**。
     *
     * 1.9.52 改语义（之前是「先出现者为准」，会静默吞掉用户的值）：
     *
     * 实测确认（llama-server b12110）——INI 里同一个 key 写两遍，
     * llama.cpp **取最后一条**：
     *     ctx-size = 8192
     *     ctx-size = 2048
     *   → 加载日志回显 `--ctx-size 2048`，`n_ctx_slot = 2048`
     * 所以「先出现者为准」是我们自己在跟 llama.cpp 打架。
     *
     * 改成后写覆盖之后，调用顺序就必须从**低优先级到高优先级**写：
     *   1) s.args（建槽时的模板）
     *   2) 结构字段（mmproj / embeddings / contextWindow）—— 推断值，可被覆盖
     *   3) s.preset（图形化参数：基础模式 + 高级模式）
     *   4) s.extraArgs（高级模式手填的命令行 —— 用户亲手写的，最高）
     *
     * 一条硬性理由：结构字段排在 preset 前面，是因为 `contextWindow` 只是
     * 「建槽时的默认上下文长度」，用户在界面里改了上下文长度就必须赢，
     * 否则「改了没反应」。
     */
    const REPEATABLE_INI_KEYS = new Set(['override-tensor'])
    const emitted = new Map() // lowerKey -> { key, value } | { key, values: any[], multi: true }
    const emit = (key, value, opts = {}) => {
      const k = String(key).trim()
      if (!k || !/^[a-z0-9][a-z0-9._-]*$/i.test(k)) return
      const lk = k.toLowerCase()
      // router 自管键不允许被用户参数/预设覆盖（防止 INI 注入或覆盖端口/模型/主机）
      if (lk === 'model' || lk === 'host' || lk === 'port' || lk === 'alias' || lk.startsWith('models-')) return
      // 防呆：lookup-cache-* 只接受文件路径，目录路径绝不能静默写进 INI
      if (LOOKUP_CACHE_KEYS.has(lk) && isExistingDirectory(value)) return
      if (opts.append || REPEATABLE_INI_KEYS.has(lk)) {
        const prev = emitted.get(lk)
        if (prev && prev.multi) { prev.values.push(value); return }
        if (prev && opts.append) { emitted.set(lk, { key: k, values: [prev.value, value], multi: true }); return }
        emitted.set(lk, { key: k, values: [value], multi: true })
        return
      }
      // 用 Map + 覆盖：保持首次出现的位置，但值取最后一次
      emitted.set(lk, { key: k, value })
    }

    /**
     * 1.9.52：**模板 args 不能因为用户设了一个参数就整个消失**。
     *
     * 旧写法 `const extra = s.extraArgs || s.args || []` 是「二选一」，
     * 于是出现这个真实故障：
     *   槽位模板 args = [-m {model} -c 4096 -ngl all --no-webui]
     *   用户在界面里只设了「温度 0.7」
     *   → extraArgs = ['--temp','0.7'] 非空 → 模板被整个丢弃
     *   → `-ngl all` 消失，模型退回 CPU 跑，且没有任何报错
     *
     * 现在把两者**拼接**（模板在前、用户参数在后），让用户参数覆盖模板里的
     * 同名项，而不是把模板整份扔掉。
     */
    const templateArgs = Array.isArray(s.args) ? s.args : []
    const extraArgs = Array.isArray(s.extraArgs) ? s.extraArgs : []
    /**
     * 第七轮 R7-RI-01：把一组命令行 args 翻译进 emitted；必须按优先级在正确阶段调用：
     * 模板 args（最低）→ 结构字段/preset → extraArgs（最高）。
     */
    const emitArgsList = (list) => {
    for (let i = 0; i < list.length; i += 1) {
      const str = String(list[i])
      // router 自管的参数一律过滤（长短两种写法都要挡）
      /**
       * 1.9.79 修：这条正则原来没有词边界（`^--(port|model|host|alias|models-.*)`），
       * 而 `--model-draft` / `--model-url` 都是以 `--model` 开头的**合法**用户参数。
       * 它们被当成「router 自管」吞掉了：用户在面板给槽位设 `--model-draft <草稿模型>`
       * 想开投机解码，生成的 INI 里一个字都没有，也没有任何告警
       * （unknownShort 只记**短**选项，长选项被吞是静默的）。
       *
       * 与 index.js 的 routerArgsFor 口径对齐：`--model`/`--port`/`--host`/`--alias`
       * 必须**整词**匹配（或 `=` 带值），只有 `--models-*` 才用前缀 —— 那些确实是
       * router 自己管理的（--models-preset / --models-max / --models-dir）。
       */
      if (/^--(port|model|host|alias)(=|$)/.test(str) || /^--models-/.test(str) || /^-m(=|$)/.test(str)) {
        // 被过滤的参数如果带独立值，值也要一起跳过
        if (str.indexOf('=') < 0 && i + 1 < list.length && !isOptionToken(list[i + 1])) i += 1
        continue
      }
      if (str.startsWith('--')) {
        const eq = str.indexOf('=')
        if (eq > 0) {
          emit(str.slice(2, eq), str.slice(eq + 1))
        } else if (i + 1 < list.length && !isOptionToken(list[i + 1])) {
          // 形态②：下一个元素是它的值
          emit(str.slice(2), list[i + 1])
          i += 1
        } else {
          // 真的没有值 → 布尔开关
          emit(str.slice(2), 'true')
        }
        continue
      }
      /**
       * 1.9.44 修 C-2：**短选项不能再直接丢掉**。
       *
       * 旧代码是 `else if (/^-/.test(str)) continue`，把 `-ngl` / `-fa` / `-t` / `-b`
       * 这类短名全部静默丢弃。而插件自己的默认槽位参数全是短选项
       * （`-m <path> --port N --host ... -c 8192 -ngl all --no-webui`），
       * 结果 router 下 GPU 层数、批大小、线程数配置**全部失效**。
       *
       * 现在：能映射到 INI 规范长名的（SHORT_OPTION_MAP）照常写入，
       * 值可以是独立 token、`=` 连接或粘连写法；映射不到的不猜，
       * 记进 unknownShort 让调用方告警（绝不静默）。
       */
      const short = parseShortOption(str)
      if (short) {
        if (short.flagOnly) {
          emit(short.key, 'true')
          continue
        }
        if (short.inlineValue != null) {
          emit(short.key, short.inlineValue)
          continue
        }
        if (i + 1 < list.length && !isOptionToken(list[i + 1])) {
          emit(short.key, list[i + 1])
          i += 1
        } else {
          // 短名后面没有值：既可能是布尔开关，也可能是用户漏写了值
          emit(short.key, 'true')
        }
        continue
      }
      if (/^-/.test(str)) unknownShort.push(str)
    }
    }
    emitArgsList(templateArgs)
    if (s.mmproj) emit('mmproj', s.mmproj)
    /**
     * 2026-12-23：同目录附带的 MTP 草稿默认挂载到该模型。
     * 本机 llama-server b13361 中独立 mtp-*.gguf 的正确组合是
     *   --model-draft <mtp 文件> --spec-type draft-mtp
     * 旧运行时不认新参数时会明确报错，不能静默只给一半。
     * 结构字段的优先级在模板 args 之上、preset/extraArgs 之下（用户手填可覆盖）。
     */
    if (s.mtp) {
      emit('model-draft', s.mtp)
      emit('spec-type', 'draft-mtp')
    }
    /**
     * 1.9.44 修 D-2：embedding 槽位必须带 `embeddings = true`（对应 `--embeddings`）。
     *
     * 实测（真机 CUDA b12100 + WeMM-Embedding-2B）：
     *   INI 不带 embeddings → `/v1/embeddings` 返回 **501**
     *   INI 带 embeddings=true → HTTP 200，dim=2048
     *
     * 原因：llama.cpp 默认**不启用** embedding 端点，必须显式 `--embeddings`。
     * INI 支持把它写成每模型键 `embeddings = true`（已验证按模型生效）。
     *
     * 插件里 `slot.embed` 是早就有的配置位（config.mjs 有校验：embed 只允许
     * 挂非 LLM 槽位），但**从没把它翻译成启动参数**——于是所有 embedding 槽位
     * 都会在请求时 501，而面板显示一切正常。index.js:999 的注释早就记下
     * 「memory 走 embeddings 是 501」，那条症状的根因就是这里。
     */
    if (s.embed === true) emit('embeddings', 'true')
    // 每个模型独立参数：这是 --models-preset 相对 --models-dir 的核心优势
    if (s.contextWindow) emit('ctx-size', Number(s.contextWindow) || 8192)
    if (s.preset && typeof s.preset === 'object') {
      const effectivePreset = filterPresetForSlot(s.preset, s)
      for (const [k, v] of Object.entries(effectivePreset)) {
        if (v == null || v === '') continue
        if ((k === 'cpu-moe' || k === 'moe-cache-fit') && (v === 'false' || v === false)) continue
        if (k === 'load-mode') {
          const lm = String(v).trim().toLowerCase()
          if (lm === 'mmap') emit('mmap', 'true')
          else if (lm === 'mlock') emit('mlock', 'true')
          else if (lm === 'mmap+mlock') { emit('mmap', 'true'); emit('mlock', 'true') }
          else if (lm === 'none') emit('no-mmap', 'true')
          else if (lm === 'dio') emit('direct-io', 'true')
          continue
        }
        if (Array.isArray(v)) {
          const vals = v.filter((item) => item != null && item !== '')
          if (vals.length) {
            emitted.delete(k.toLowerCase())
            for (const item of vals) emit(k, item, { append: true })
          }
        }
        else emit(k, v)
      }
    }
    /**
     * 槽位自定义参数透传（过滤掉 router 自己管的 --port/--model/--host）。
     *
     * `extra` 已在上面定义（模板 args + 用户参数拼接），这里只做翻译。
     *
     * 两种形态都要支持，漏了任何一种都会静默丢配置：
     *   ① `--flag=value`   → `flag = value`
     *   ② `--flag value`   → `flag = value`  ← 这种最容易漏：只看单个元素
     *     会把它当成布尔开关，写成 `flag = true`，value 直接消失
     *   （实测踩过：`--n-gpu-layers 99` 被写成 `n-gpu-layers = true`，
     *    结果 GPU 层数配置全丢，模型跑 CPU 上还查不出原因）
     */
    emitArgsList(extraArgs)
    // 2026-12-23：双框架模式下小工具模型强制纯 CPU，避免与 Strata 争抢单卡显存
    if (s.cpuOnly === true) {
      emitted.delete('n-cpu-moe')
      emitted.delete('cpu-moe')
      emitted.delete('moe-cache-fit')
      emitted.delete('moe-cache-mib')
      emitted.delete('moe-cache-host-mib')
      emitted.delete('model-draft')
      emitted.delete('spec-type')
      emit('n-gpu-layers', '0')
    }
    // 2026-12-24：llama-server 即使 -ngl 0 + --no-mmproj-offload 仍会把 compute buffer 放到 CUDA0，加 device = none 彻底走纯 CPU
    const nglEntry = emitted.get('n-gpu-layers')
    if (s.cpuOnly === true || (nglEntry && String(nglEntry.value).trim() === '0')) {
      emitted.delete('mmproj-offload')
      emit('no-mmproj-offload', 'true')
      emit('device', 'none')
    }
    /**
     * 1.9.52：终于把 `emitted` Map 落成文本。
     *
     * 顺序上有个约束：`model =` 必须是段里第一条（llama.cpp 靠它认模型），
     * 而它不在 emitted 里（由上面单独写）。其余键按**首次出现的位置**输出，
     * 值取最后一次（后写覆盖）——这样文件可读性不随覆盖次数抖动。
     */
    for (const entry of emitted.values()) {
      if (entry.multi) {
        for (const v of entry.values) lines.push(`${entry.key} = ${iniValue(v)}`)
      } else {
        lines.push(`${entry.key} = ${iniValue(entry.value)}`)
      }
    }
    lines.push('')
    sections.push({ slotId: s.id, section: name })
  }
  return { text: lines.join('\n'), sections, unknownShort }
}

/**
 * 解析 router 的 /v1/models 响应，得到「已加载 / 未加载 / 上下文长度」。
 *
 * router 模式下这个接口比旧版丰富得多：每个模型带 `status.value`
 * （`unloaded` / `loaded` / `loading`）。
 *
 * **重要陷阱（实测确认）**：响应里的 `context_length` 是**模型训练时的
 * 上下文长度**（如 32768），不是实际运行时分配的 `n_ctx_slot`。
 * 实测：INI 里写 `ctx-size = 2048`，日志显示 `n_ctx_slot = 2048`，
 * 但 `/v1/models` 的 `context_length` 仍然是 32768。
 * 所以这个字段**不能**用来向用户展示「当前上下文窗口」——
 * 否则用户会以为翻译模型有 32k 上下文，实际只有 2k，调用超长文本直接被截断。
 * 这里如实标注 `ctx` 是「模型能力上限」，另由 slot 配置提供运行值。
 *
 * @param {any} payload  /v1/models 的 JSON
 * @returns {Array<{id:string, loaded:boolean, loading:boolean, ctxMax:number|null, source:string}>}
 */
export function parseRouterModels(payload) {
  const data = payload && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : []
  const out = []
  for (const m of data) {
    if (!m || !m.id) continue
    const st = m.status && typeof m.status === 'object' ? m.status : {}
    const value = String(st.value || '').toLowerCase()
    out.push({
      id: String(m.id),
      // `loaded` 才算真的在显存里；`unloaded` 是路由表里有但没加载
      loaded: value === 'loaded',
      loading: value === 'loading',
      // 注意：这是模型能力上限，不是运行时的 n_ctx_slot（见上方注释）
      ctxMax: typeof m.context_length === 'number' ? m.context_length : null,
      // 只有 preset 来源的模型才能被本插件管理
      source: m.source || '',
    })
  }
  return out
}

/**
 * 写出 INI 文件。只有内容变化时才写，避免每次启动都改动 mtime
 * （无谓的磁盘写 + 让用户以为配置被改）。
 *
 * @returns {{written:boolean, path:string, sections:Array}}
 */
export function writePreset(dataRoot, slots, backend = '') {
  const file = presetPath(dataRoot, backend)
  const { text, sections, unknownShort } = buildPresetIni(slots)
  let prev = ''
  try { prev = fs.readFileSync(file, 'utf8') } catch { /* 不存在 */ }
  // 1.9.73：把 `text` 一并返回。调用方（index.js 的 routerPresetFor）要用它算
  // router 重启判定用的 signature——只比「段名」会漏掉「只改参数」的情况（修 P1-4）。
  if (prev === text) return { written: false, path: file, sections, text, unknownShort }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
    return { written: true, path: file, sections, text, unknownShort }
  } catch (e) {
    throw new Error('写出 router 模型清单失败：' + ((e && e.message) || e))
  }
}

/** 1.9.119：--models-max 的共享默认值（routerArgs 与 supervisor 兜底路径同源）。 */
export const DEFAULT_MODELS_MAX = 4
/** 1.9.119：router 显存余量默认值（index.js 的默认策略与测试共用同一常量）。 */
export const DEFAULT_ROUTER_MEMORY_MARGIN_MB = 1536

/** router 需要的启动参数（不含 exe，exe 由 supervisor 的 exeForSlot 决定） */
export function routerArgs({ presetFile, port, host = '127.0.0.1', modelsMax = DEFAULT_MODELS_MAX, memoryMarginMB = 0, extra = [] }) {
  const args = [
    '--models-preset', presetFile,
    '--host', host,
    '--port', String(port),
    // llama.cpp 的 router 默认 4；0 表示不限。限制它才能让 LRU 生效，
    // 否则模型越加越多直到显存爆掉。
    '--models-max', String(modelsMax > 0 ? modelsMax : DEFAULT_MODELS_MAX),
  ]
  // 显存保护：新模型装不下时按 LRU 卸载旧模型，而不是 OOM 崩溃。
  // 0 = 关闭（llama.cpp 默认），这里只在用户明确配置时传。
  if (memoryMarginMB > 0) args.push('--models-memory-margin', String(memoryMarginMB))
  for (const a of extra || []) args.push(String(a))
  return args
}

/** 判断一个 backend 是否应该走 router（只有 llama.cpp 系有这能力） */
export function usesRouter(backend) {
  return typeof backend === 'string' && backend.startsWith('llamacpp')
}

    /* -------------------------------------------------- Studio & Scheduler --- */
    function fmtMb(mb) {
      const n = Number(mb) || 0
      if (n <= 0) return '0 MB'
      return n >= 1024 ? (n / 1024).toFixed(1) + ' GB' : Math.round(n) + ' MB'
    }

    function stageTone(st) {
      if (st === 'done') return 'ok'
      if (st === 'running') return 'info'
      if (st === 'failed') return 'err'
      return 'idle'
    }

    function stageLabelText(st) {
      if (st === 'done') return '已完成'
      if (st === 'running') return '执行中'
      if (st === 'failed') return '失败'
      if (st === 'cancelled') return '已取消'
      if (st === 'skipped') return '已跳过'
      return '待执行'
    }

    function wfStatusTone(st) {
      if (st === 'done') return 'ok'
      if (st === 'running') return 'info'
      if (st === 'awaiting-review') return 'warn'
      if (st === 'failed') return 'err'
      if (st === 'cancelled' || st === 'paused') return 'warn'
      return 'idle'
    }

    function wfStatusText(st) {
      if (st === 'done') return '已完成'
      if (st === 'running') return '生成中'
      if (st === 'awaiting-review') return '待审分镜'
      if (st === 'failed') return '失败'
      if (st === 'cancelled') return '已取消'
      if (st === 'paused') return '已暂停'
      return st || '待命'
    }

    function assetUrlOf(wf, absPath) {
      if (!wf || !wf.id || !wf.dir || !absPath) return ''
      const base = String(wf.dir).replace(/\\/g, '/').replace(/\/+$/, '')
      const full = String(absPath).replace(/\\/g, '/')
      if (!full.toLowerCase().startsWith(base.toLowerCase() + '/')) return ''
      const rel = full.slice(base.length + 1)
      const ver = wf.updatedAt ? ('&v=' + encodeURIComponent(String(wf.updatedAt))) : ''
      return ROUTE + '/workflow/asset?id=' + encodeURIComponent(wf.id) + '&file=' + encodeURIComponent(rel) + ver
    }

    function renderSchedulerStrip(ctx) {
      const sched = (ctx.s && ctx.s.scheduler) || null
      const budgets = (sched && sched.budgets) || { vramBudgetMB: 0, ramBudgetMB: 0, totalRamMB: 0, freeRamMB: 0 }
      const rawGpus = (sched && Array.isArray(sched.gpus) && sched.gpus.length) ? sched.gpus : []
      const rawComputeBase = String((ctx.c && ctx.c.computeBase) || '').trim().toLowerCase()
      const curBe = String(ctx.currentBackend || (ctx.c && ctx.c.backendPref) || '').trim().toLowerCase()
      const inferredBase = curBe.endsWith('-cuda') ? 'cuda'
        : ((curBe.endsWith('-rocm') || curBe.endsWith('-hip')) ? 'rocm'
          : (curBe.endsWith('-vulkan') ? 'vulkan'
            : (curBe.endsWith('-sycl') ? 'sycl'
              : (curBe === 'flm' ? 'npu' : ''))))
      const effectiveBase = /^(vulkan|cuda|rocm)$/.test(rawComputeBase) ? rawComputeBase : inferredBase
      const prefGpuRaw = String((ctx.c && ctx.c.preferredGpu) || '').trim().toLowerCase()
      const physGpus = extractPhysGpus(ctx.health, ctx.backends)
      const q = (sched && Array.isArray(sched.queue)) ? sched.queue : []
      const engines = (sched && Array.isArray(sched.engines)) ? sched.engines : []
      const pool = (sched && sched.pool) || null
      const caps = (sched && sched.capabilities) || null
      const drivers = (sched && Array.isArray(sched.drivers)) ? sched.drivers : []
      const stats = (sched && sched.stats) || {}
      const hasGpuLoaded = engines.some((e) => e && e.loaded && e.device === 'gpu')

      let gpus = rawGpus
      if (/^(vulkan|cuda|rocm)$/.test(effectiveBase)) {
        gpus = gpus.filter((g) => {
          if (!g) return false
          const matched = physGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return evaluateGpuCompatibility(matched || g, effectiveBase, ctx.backends, physGpus).compatible === true
        })
      } else if (effectiveBase === 'sycl') {
        gpus = gpus.filter((g) => {
          if (!g) return false
          const matched = physGpus.find((p) => (p.index != null && g.index != null && Number(p.index) === Number(g.index))
            || (p.name && g.name && String(p.name).toLowerCase() === String(g.name).toLowerCase()))
          return String((matched || g).vendor || '').toLowerCase() === 'intel'
        })
      } else if (effectiveBase === 'npu' && !hasGpuLoaded) {
        gpus = []
      }
      if (prefGpuRaw === 'cpu') {
        gpus = []
      } else if (/^\d+(?:,\d+)*$/.test(prefGpuRaw)) {
        const allowIdx = new Set(prefGpuRaw.split(',').map((x) => x.trim()).filter(Boolean))
        gpus = gpus.filter((g) => g && (g.index == null || allowIdx.has(String(g.index))))
      }

      const ramUsed = Math.max(0, (Number(budgets.totalRamMB) || 0) - (Number(budgets.freeRamMB) || 0))
      const warmUsed = pool ? (Number(pool.warmUsedMB) || 0) : ramUsed
      const warmBudget = pool ? (Number(pool.warmBudgetMB) || Number(budgets.ramBudgetMB) || 0) : (Number(budgets.totalRamMB) || 0)
      const warmPct = warmBudget > 0 ? Math.min(100, Math.round((warmUsed / warmBudget) * 100)) : 0
      const baseFiltered = /^(vulkan|cuda|rocm|sycl|npu)$/.test(effectiveBase) || !!prefGpuRaw
      const displayTotalPoolMB = baseFiltered
        ? (gpus.reduce((sum, g) => sum + (Number(g.vramBudgetMB) || Number(g.vramTotalMB) || 0), 0) + warmBudget)
        : (pool ? Number(pool.totalPoolMB) || 0 : 0)
      const displayUsedPoolMB = baseFiltered
        ? (gpus.reduce((sum, g) => sum + (g.realVramUsedMB != null ? Number(g.realVramUsedMB) : (Number(g.usedVramMB) || 0)), 0) + warmUsed)
        : (pool ? Number(pool.usedPoolMB) || 0 : 0)
      const loadedAny = engines.some((e) => e.loaded && e.device === 'gpu')
      const openBreakers = drivers.filter((d) => d && d.breaker && d.breaker.state === 'open')
      const modLabels = { chat: '对话', vision: '视觉', translate: '翻译', embed: '向量', tts: '语音合成', asr: '语音识别', image: '生图', video: '视频' }
      const modKeys = caps ? Object.keys(modLabels).filter((k) => caps[k]) : []
      const showNpuPill = hasNpu(ctx.s) && !!(pool && pool.npuActive)
      const envBadgeText = /^(vulkan|cuda|rocm|sycl)$/.test(effectiveBase)
        ? (effectiveBase.toUpperCase() + ' 基底')
        : (effectiveBase === 'npu' ? 'NPU 环境' : (prefGpuRaw === 'cpu' ? 'CPU 温层' : ''))

      return h('section', { className: 'hc-card hc-sched-card', 'data-testid': 'dnp-scheduler-strip' },
        h('div', { className: 'hc-card-head' },
          h('div', { className: 'hc-card-title' },
            h(Icon, { name: 'cpu', size: 15 }),
            '统一分层运行池',
            envBadgeText ? h(Pill, { tone: 'neutral' }, envBadgeText) : null),
          h('div', { className: 'hc-card-side' },
            displayTotalPoolMB > 0
              ? h(Pill, { tone: 'info' }, '总池 ' + fmtMb(displayTotalPoolMB) + '（已用 ' + fmtMb(displayUsedPoolMB) + '）')
              : null,
            showNpuPill ? h(Pill, { tone: 'ok', dot: true }, 'NPU 通道活跃') : null,
            openBreakers.length > 0
              ? h(React.Fragment, null,
                h(Pill, { tone: 'warn', dot: true }, openBreakers.length + ' 项驱动熔断'),
                h(Btn, {
                  label: '重置熔断', kind: 'secondary', small: true, icon: 'refresh',
                  disabled: ctx.busy,
                  onClick: () => ctx.post('scheduler/breaker/reset', {}, '重置驱动熔断器', () => ctx.refresh(true)),
                }))
              : h(Pill, { tone: loadedAny ? 'info' : 'ok', dot: true }, loadedAny ? '热层运行中' : '热层待命'),
            h(Btn, {
              label: '释放显存', kind: 'ghost', small: true, icon: 'zap',
              disabled: ctx.busy,
              onClick: () => ctx.post('scheduler/evict', {}, '释放空闲 GPU 资源', () => ctx.refresh(true)),
            }))),
        h('div', { className: 'hc-card-body' },
          h('div', { className: 'hc-gpu-grid' },
            gpus.map((g) => {
              const effBudget = Number(g.effectiveBudgetMB) > 0 ? Number(g.effectiveBudgetMB) : (Number(g.vramBudgetMB) || 0)
              const dispUsed = g.realVramUsedMB != null ? Number(g.realVramUsedMB) : (Number(g.usedVramMB) || 0)
              const dispDenom = g.realVramUsedMB != null && Number(g.vramTotalMB) > 0 ? Number(g.vramTotalMB) : effBudget
              const pct = dispDenom > 0 ? Math.min(100, Math.round((dispUsed / dispDenom) * 100)) : 0
              const activeL = g.activeLeases && g.activeLeases[0]
              const loadedNames = (g.loadedEngines || []).map((e) => e.label)
              const extNote = Number(g.externalVramMB) > 0 ? (' · 外部 ' + fmtMb(g.externalVramMB)) : ''
              const wmNote = g.watermark === 'critical' ? ' · 高水位' : (g.watermark === 'tight' ? ' · 偏紧' : '')
              const tierTag = activeL && activeL.placement && activeL.placement.tier === 'hybrid' ? '（混合溢出）' : ''
              return h('div', { key: g.id, className: 'hc-meter' },
                h('div', { className: 'hc-meter-top' },
                  h('span', { className: 'hc-meter-label' }, '热层 GPU' + g.index + ' · ' + (g.name || '显卡')),
                  h('span', { className: 'hc-meter-val' }, fmtMb(dispUsed) + ' / ' + fmtMb(dispDenom))),
                h('div', { className: 'hc-progress' },
                  h('span', { className: 'hc-progress-fill', style: { width: pct + '%' } })),
                h('div', { className: 'hc-meter-sub' },
                  (activeL ? ('占用：' + activeL.label + tierTag) : (loadedNames.length ? ('驻留：' + loadedNames.join(' · ')) : '空闲')) + extNote + wmNote))
            }),
            h('div', { className: 'hc-meter' },
              h('div', { className: 'hc-meter-top' },
                h('span', { className: 'hc-meter-label' }, '温层 · 内存池 RAM'),
                h('span', { className: 'hc-meter-val' }, fmtMb(warmUsed) + ' / ' + fmtMb(warmBudget))),
              h('div', { className: 'hc-progress' },
                h('span', { className: 'hc-progress-fill is-ram', style: { width: warmPct + '%' } })),
              h('div', { className: 'hc-meter-sub' },
                '系统剩余 ' + fmtMb(budgets.freeRamMB) +
                (budgets.ramWatermark === 'critical' ? ' · 高水位' : (budgets.ramWatermark === 'tight' ? ' · 偏紧' : '')) +
                ' · ' + (sched && sched.preemptPolicy === 'queue' ? '严格排队' : sched && sched.preemptPolicy === 'preempt' ? '立即抢占' : '安全点插队') +
                ' · 排队 ' + q.length +
                ((Number(stats.spills) || Number(stats.demotions)) ? (' · 溢出 ' + (stats.spills || 0) + ' / 降级 ' + (stats.demotions || 0)) : '')))),
          modKeys.length > 0
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--hc-line, rgba(255,255,255,.08))' } },
              modKeys.map((k) => {
                const c = caps[k]
                const tone = !c.healthy ? 'warn' : (c.busy ? 'info' : (c.loaded ? 'ok' : 'idle'))
                const suffix = !c.healthy ? ' · 熔断' : (c.busy ? ' · 忙' : (c.loaded ? ' · 驻留' : ''))
                const modDrivers = drivers.filter((d) => d && Array.isArray(d.modalities) && d.modalities.includes(k))
                const titleMsg = modDrivers.map((d) => {
                  const lf = d.breaker && d.breaker.lastFailure
                  return d.label + (d.breaker && d.breaker.state === 'open' ? ('（熔断' + (lf && lf.message ? '：' + lf.message : '') + '）') : (c.busy ? '（运行中）' : (c.loaded ? '（已驻留）' : '（待命）')))
                }).join('；')
                return h(Pill, { key: 'mod-' + k, tone, dot: c.loaded || !c.healthy, title: titleMsg || undefined }, modLabels[k] + suffix)
              }))
            : null))
    }

    function StudioShotCard(props) {
      const { sh, activeWf, ctx } = props
      const [editing, setEditing] = useState(false)
      const [form, setForm] = useState({
        title: sh.title || '',
        narration: sh.narration || '',
        visualPrompt: sh.visualPrompt || '',
        durationSec: String(sh.durationSec || 4),
        motion: sh.motion || 'zoom-in',
      })
      const thumbUrl = assetUrlOf(activeWf, sh.framePath)
      const audioUrl = assetUrlOf(activeWf, sh.audioPath)

      const startEdit = () => {
        setForm({
          title: sh.title || '',
          narration: sh.narration || '',
          visualPrompt: sh.visualPrompt || '',
          durationSec: String(sh.durationSec || 4),
          motion: sh.motion || 'zoom-in',
        })
        setEditing(true)
      }
      const saveEdit = () => {
        ctx.post('workflow/update-shot', {
          id: activeWf.id,
          shotIndex: sh.index,
          patch: {
            title: form.title,
            narration: form.narration,
            visualPrompt: form.visualPrompt,
            durationSec: Number(form.durationSec) || 4,
            motion: form.motion || 'zoom-in',
          },
        }, '保存分镜 ' + sh.index, () => {
          setEditing(false)
          ctx.refresh(true)
        })
      }

      return h('div', { className: 'hc-shot-card' },
        thumbUrl
          ? h('div', { className: 'hc-shot-thumb-wrap' },
            h('img', { className: 'hc-shot-thumb', src: thumbUrl, alt: sh.title || ('镜头 ' + sh.index), loading: 'lazy' }))
          : null,
        h('div', { className: 'hc-shot-top' },
          h('span', { className: 'hc-alias-chip' }, '镜头 ' + String(sh.index).padStart(2, '0')),
          h(Pill, { tone: sh.clipPath || sh.framePath ? 'ok' : 'idle' }, sh.clipPath ? '视频已出' : sh.framePath ? '画面已出' : '待生成')),
        editing
          ? h('div', { className: 'hc-shot-editor' },
            h('input', { className: 'hc-input', value: form.title, placeholder: '镜头标题', onChange: (e) => setForm((f) => ({ ...f, title: e.target.value })) }),
            h('textarea', { className: 'hc-textarea', rows: 2, value: form.narration, placeholder: '旁白 / 正文', onChange: (e) => setForm((f) => ({ ...f, narration: e.target.value })) }),
            h('textarea', { className: 'hc-textarea', rows: 2, value: form.visualPrompt, placeholder: '画面描述 Prompt', onChange: (e) => setForm((f) => ({ ...f, visualPrompt: e.target.value })) }),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h('input', { type: 'number', min: 1, max: 30, step: 0.5, className: 'hc-input is-mono', style: { maxWidth: 80 }, value: form.durationSec, onChange: (e) => setForm((f) => ({ ...f, durationSec: e.target.value })) }),
              h('span', { className: 'hc-shot-dur' }, '秒'),
              h('select', { className: 'hc-select hc-select-sm', value: form.motion || 'zoom-in', onChange: (e) => setForm((f) => ({ ...f, motion: e.target.value })) },
                h('option', { value: 'zoom-in' }, '推进'),
                h('option', { value: 'zoom-out' }, '拉远'),
                h('option', { value: 'pan-left' }, '左移'),
                h('option', { value: 'pan-right' }, '右移')),
              h('span', { style: { flex: 1 } }),
              h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setEditing(false) }),
              h(Btn, { label: '保存', kind: 'primary', small: true, disabled: ctx.busy, onClick: saveEdit })))
          : h(React.Fragment, null,
            h('div', { className: 'hc-shot-title' }, sh.title),
            h('div', { className: 'hc-shot-body' }, sh.narration || sh.caption || ''),
            sh.qaNote ? h('div', { className: 'hc-shot-qa' }, 'QA：' + sh.qaNote) : null,
            audioUrl ? h('audio', { className: 'hc-shot-audio', controls: true, preload: 'none', src: audioUrl }) : null,
            h('div', { className: 'hc-shot-foot' },
              h('span', { className: 'hc-shot-dur' }, (sh.durationSec || 3.5) + 's · ' + (sh.motion || 'zoom-in')),
              h('div', { style: { display: 'flex', gap: 4 } },
                h(Btn, { label: '编辑', kind: 'ghost', small: true, icon: 'edit', disabled: activeWf.status === 'running' || ctx.busy, onClick: startEdit }),
                h(Btn, { label: '重做', kind: 'ghost', small: true, icon: 'refresh', disabled: activeWf.status === 'running' || ctx.busy, onClick: () => ctx.post('workflow/retry-shot', { id: activeWf.id, shotIndex: sh.index }, '重做镜头 ' + sh.index, () => ctx.refresh(true)) })))))
    }

    function renderStudioView(ctx) {
      const media = (ctx.s && ctx.s.media) || {}
      const ff = media.ffmpeg || { available: false }
      const imgSt = media.image || { resolvedBackend: 'svg-card' }
      const vidSt = media.video || { resolvedBackend: 'ffmpeg-kenburns' }
      const ttsSt = (ctx.s && ctx.s.tts) || {}
      const mergedSlots = mergeSlots(ctx.slots, ctx.c && ctx.c.slots)
      const llmSlots = mergedSlots.filter((x) => x && x.embed !== true && x.enabled !== false)
      const visionSlots = llmSlots.filter((x) => x.role === 'vision' || !!x.mmproj)
      const visionSlot = visionSlots[0] || null
      const workflows = (ctx.s && Array.isArray(ctx.s.workflows)) ? ctx.s.workflows : []
      const activeWf = workflows.find((w) => w.id === ctx.selectedWfId) || workflows[0] || null
      const draft = ctx.wfDraft || { prompt: '', kind: 'video', aspect: '16:9', shotCount: 4, scriptSlot: '', speed: '1', enableQa: false, burnSubtitles: false, scriptOnly: false }
      const setDraft = ctx.setWfDraft
      const outVideoUrl = activeWf && /\.mp4$/i.test(String(activeWf.outputPath || '')) ? assetUrlOf(activeWf, activeWf.outputPath) : ''
      const outGalleryUrl = activeWf && /\.html$/i.test(String(activeWf.outputPath || '')) ? assetUrlOf(activeWf, activeWf.outputPath) : ''

      const presets = [
        { label: '科普短视频', kind: 'video', aspect: '16:9', prompt: '用 4 个镜头通俗解释：为什么双 16G 显卡 + 32G 内存可以同时跑 Strata 大模型与本地 AI 视频工作流。' },
        { label: '产品图文卡片', kind: 'graphic', aspect: '3:4', prompt: '生成一套「燧心 Hearthcore 开放本地 AI 工坊」产品亮点介绍图文卡片，突出开放接口与分卡调度。' },
        { label: '竖屏口播', kind: 'video', aspect: '9:16', prompt: '做一个面向开发者的竖屏短视频：如何同时保持外部 OpenAI 兼容接口随时可用与后台长任务自动出片。' },
      ]

      const imgProg = imgSt && imgSt.progress && imgSt.progress.state === 'running' ? imgSt.progress : null
      const vidProg = vidSt && vidSt.progress && vidSt.progress.state === 'running' ? vidSt.progress : null
      const sdProg = vidProg || imgProg

      return h('div', { className: 'hc-studio' },
        renderSchedulerStrip(ctx),
        sdProg ? h('section', { className: 'hc-card', 'data-testid': 'dnp-sd-progress' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'spark', size: 15 }), sdProg.label || (vidProg ? '正在生成视频…' : '正在生成图片…'))),
          h('div', { className: 'hc-card-body' },
            h('div', { className: 'hc-progress' + (sdProg.percent == null ? ' is-indet' : '') },
              h('i', { style: sdProg.percent != null ? { width: sdProg.percent + '%' } : undefined })),
            h('div', { className: 'hc-form-hint' },
              (sdProg.totalSteps > 0 ? (`第 ${sdProg.step || 0}/${sdProg.totalSteps} 步`) : '扩散推理中…')
              + (sdProg.percent != null ? (`（${sdProg.percent}%）`) : '')))) : null,

        // 一句话创作台 + 管线模型路由栏
        h('section', { className: 'hc-card hc-composer-card', 'data-testid': 'dnp-studio-composer' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'wand', size: 15 }), '一句话视频 / 图文创作台'),
            h('div', { className: 'hc-card-side' },
              h(Pill, { tone: ff.available ? 'ok' : 'warn' }, ff.available ? 'ffmpeg 就绪' : '缺 ffmpeg'),
              h(Pill, { tone: 'info' }, '生图：' + imgSt.resolvedBackend),
              h(Pill, { tone: 'info' }, '视频：' + vidSt.resolvedBackend))),
          h('div', { className: 'hc-card-body' },
            h('textarea', {
              className: 'hc-textarea hc-composer-box',
              rows: 3,
              placeholder: '输入一句话指令，例如：用 4 个镜头介绍本地 AI 推理调度器的工作原理，输出 16:9 动态视频…',
              value: draft.prompt,
              onChange: (e) => setDraft((d) => ({ ...d, prompt: e.target.value })),
            }),
            h('div', { className: 'hc-preset-chips' },
              presets.map((p) => h('button', {
                key: p.label,
                type: 'button',
                className: 'hc-chip-btn',
                onClick: () => setDraft((d) => ({ ...d, prompt: p.prompt, kind: p.kind, aspect: p.aspect })),
              }, p.label))),
            // 管线模型路由栏（全部 4 类模型 + 设备一键直达）
            h('div', { className: 'hc-routing-bar' },
              h('label', { className: 'hc-route-item' },
                h('span', null, '文稿模型'),
                h('select', { className: 'hc-select hc-select-sm', value: draft.scriptSlot || '', onChange: (e) => setDraft((d) => ({ ...d, scriptSlot: e.target.value })) },
                  h('option', { value: '' }, '自动（主 chat）'),
                  llmSlots.map((sl) => h('option', { key: sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' (' + (sl.backend || '') + ')')))),
              h('label', { className: 'hc-route-item' },
                h('span', null, '配音语速'),
                h('select', { className: 'hc-select hc-select-sm', value: String(draft.speed || '1'), disabled: !(ttsSt.enabled && ttsSt.activeModel), onChange: (e) => setDraft((d) => ({ ...d, speed: e.target.value })) },
                  h('option', { value: '0.85' }, '0.85x'),
                  h('option', { value: '1' }, '1.0x'),
                  h('option', { value: '1.15' }, '1.15x'),
                  h('option', { value: '1.3' }, '1.3x'))),
              h('label', { className: 'hc-route-item' },
                h('span', null, '质检模型'),
                h('select', { className: 'hc-select hc-select-sm', value: draft.qaSlot || '', disabled: !visionSlot, onChange: (e) => setDraft((d) => ({ ...d, qaSlot: e.target.value })) },
                  h('option', { value: '' }, visionSlot ? ('自动（' + (visionSlot.alias || visionSlot.id) + '）') : '无视觉模型'),
                  visionSlots.map((sl) => h('option', { key: sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' (' + (sl.backend || '') + ')')))),
              h('label', { className: 'hc-route-check' },
                h('input', { type: 'checkbox', checked: !!draft.enableQa, disabled: !visionSlot, onChange: (e) => setDraft((d) => ({ ...d, enableQa: e.target.checked })) }),
                h('span', null, '启用 VLM 质检')),
              h('label', { className: 'hc-route-check' },
                h('input', {
                  type: 'checkbox',
                  checked: draft.burnSubtitles !== undefined ? !!draft.burnSubtitles : !!(ctx.c && ctx.c.workflow && ctx.c.workflow.burnSubtitles),
                  onChange: (e) => setDraft((d) => ({ ...d, burnSubtitles: e.target.checked })),
                }),
                h('span', null, '硬烧字幕')),
              h('label', { className: 'hc-route-check' },
                h('input', { type: 'checkbox', checked: !!draft.scriptOnly, onChange: (e) => setDraft((d) => ({ ...d, scriptOnly: e.target.checked })) }),
                h('span', null, '先审分镜')),
              h(Btn, {
                label: '模型/显卡设置', kind: 'ghost', small: true, icon: 'sliders',
                onClick: () => { if (ctx.goto) ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('media') },
              })),
            h('div', { className: 'hc-routing-bar', style: { marginTop: 6 } },
              h('label', { className: 'hc-route-item', style: { flex: '1 1 200px' } },
                h('span', null, 'BGM 音频'),
                h('input', {
                  className: 'hc-input is-mono',
                  style: { minWidth: 140 },
                  placeholder: '可选：本机 bgm.mp3/wav 路径',
                  value: draft.bgmPath || '',
                  onChange: (e) => setDraft((d) => ({ ...d, bgmPath: e.target.value })),
                })),
              h('label', { className: 'hc-route-item' },
                h('span', null, '音量'),
                h('input', {
                  type: 'number', min: 0.02, max: 1, step: 0.02,
                  className: 'hc-input is-mono',
                  style: { maxWidth: 72 },
                  value: draft.bgmVolume != null ? draft.bgmVolume : '0.18',
                  onChange: (e) => setDraft((d) => ({ ...d, bgmVolume: e.target.value })),
                })),
              h('label', { className: 'hc-route-item', style: { flex: '1 1 200px' } },
                h('span', null, '参考音色'),
                h('input', {
                  className: 'hc-input is-mono',
                  style: { minWidth: 140 },
                  disabled: !(ttsSt.enabled && ttsSt.activeModel),
                  placeholder: '可选：语音克隆参考 WAV 路径',
                  value: draft.refAudio || '',
                  onChange: (e) => setDraft((d) => ({ ...d, refAudio: e.target.value })),
                }))),
            h('div', { className: 'hc-composer-bar' },
              h('div', { className: 'hc-composer-opts' },
                h('div', { className: 'hc-seg' },
                  h('button', { type: 'button', className: 'hc-seg-btn' + (draft.kind === 'video' ? ' is-active' : ''), onClick: () => setDraft((d) => ({ ...d, kind: 'video' })) }, h(Icon, { name: 'film', size: 13 }), '视频成片'),
                  h('button', { type: 'button', className: 'hc-seg-btn' + (draft.kind === 'graphic' ? ' is-active' : ''), onClick: () => setDraft((d) => ({ ...d, kind: 'graphic' })) }, h(Icon, { name: 'image', size: 13 }), '图文卡片')),
                h('select', { className: 'hc-select hc-select-sm', value: draft.aspect, onChange: (e) => setDraft((d) => ({ ...d, aspect: e.target.value })) },
                  h('option', { value: '16:9' }, '16:9 横屏'),
                  h('option', { value: '9:16' }, '9:16 竖屏'),
                  h('option', { value: '3:4' }, '3:4 图文'),
                  h('option', { value: '1:1' }, '1:1 方形')),
                h('select', { className: 'hc-select hc-select-sm', value: String(draft.shotCount), onChange: (e) => setDraft((d) => ({ ...d, shotCount: Number(e.target.value) || 4 })) },
                  h('option', { value: '3' }, '3 镜'),
                  h('option', { value: '4' }, '4 镜'),
                  h('option', { value: '6' }, '6 镜'),
                  h('option', { value: '8' }, '8 镜'))),
              h(Btn, {
                label: draft.scriptOnly ? '先生成分镜' : '开始创作', kind: 'primary', icon: 'play',
                disabled: ctx.busy || !String(draft.prompt || '').trim(),
                onClick: () => ctx.post('workflow/start', {
                  prompt: draft.prompt.trim(),
                  kind: draft.kind,
                  aspect: draft.aspect,
                  shotCount: draft.shotCount,
                  scriptSlot: draft.scriptSlot || '',
                  qaSlot: draft.qaSlot || '',
                  speed: Number(draft.speed) || 1,
                  refAudio: String(draft.refAudio || '').trim(),
                  bgmPath: String(draft.bgmPath || '').trim(),
                  ...(draft.bgmVolume !== '' && draft.bgmVolume != null && Number.isFinite(Number(draft.bgmVolume))
                    ? { bgmVolume: Number(draft.bgmVolume) }
                    : {}),
                  enableQa: !!draft.enableQa,
                  burnSubtitles: draft.burnSubtitles !== undefined ? !!draft.burnSubtitles : !!(ctx.c && ctx.c.workflow && ctx.c.workflow.burnSubtitles),
                  scriptOnly: !!draft.scriptOnly,
                }, '启动创作工作流', (data) => {
                  if (data && data.project && data.project.id) ctx.setSelectedWfId(data.project.id)
                  ctx.refresh(true)
                }),
              })))),

        // 当前项目阶段批处理流水线 + 内嵌成片预览 + 可编辑分镜画板
        activeWf
          ? h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-active' },
            h('div', { className: 'hc-card-head' },
              h('div', { className: 'hc-card-title' },
                h(Icon, { name: activeWf.kind === 'graphic' ? 'image' : 'film', size: 15 }),
                activeWf.title || activeWf.prompt,
                h(Pill, { tone: wfStatusTone(activeWf.status), dot: true }, wfStatusText(activeWf.status))),
              h('div', { className: 'hc-card-side' },
                activeWf.status === 'awaiting-review'
                  ? h(Btn, { label: '确认分镜并继续出片', kind: 'primary', small: true, icon: 'play', disabled: ctx.busy, onClick: () => ctx.post('workflow/resume', { id: activeWf.id }, '继续生成音画', () => ctx.refresh(true)) })
                  : activeWf.status === 'running'
                    ? h(Btn, { label: '取消', kind: 'danger', small: true, icon: 'stop', disabled: ctx.busy, onClick: () => ctx.post('workflow/cancel', { id: activeWf.id }, '取消工作流', () => ctx.refresh(true)) })
                    : h(Btn, { label: '断点续跑', kind: 'secondary', small: true, icon: 'refresh', disabled: ctx.busy, onClick: () => ctx.post('workflow/resume', { id: activeWf.id }, '续跑工作流', () => ctx.refresh(true)) }),
                h(Btn, { label: '打开目录', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: activeWf.id }, '打开项目目录') }))),
            h('div', { className: 'hc-card-body' },
              h('div', { className: 'hc-stage-pipeline' },
                (activeWf.stages || []).map((st, idx) => h('div', { key: st.id, className: 'hc-pipe-step is-' + (st.status || 'pending') },
                  h('div', { className: 'hc-pipe-num' }, String(idx + 1)),
                  h('div', { className: 'hc-pipe-info' },
                    h('div', { className: 'hc-pipe-name' }, st.label),
                    h('div', { className: 'hc-pipe-note' }, st.note || stageLabelText(st.status)))))),
              outVideoUrl
                ? h('div', { className: 'hc-video-preview-wrap' },
                  h('video', { className: 'hc-video-preview', controls: true, playsInline: true, preload: 'metadata', src: outVideoUrl }))
                : null,
              activeWf.outputPath
                ? h('div', { className: 'hc-output-bar' },
                  h(Icon, { name: 'check', size: 14 }),
                  h('span', null, '产物：'),
                  h('code', { style: { flex: 1, minWidth: 0 } }, activeWf.outputPath),
                  outGalleryUrl ? h('a', { className: 'hc-btn is-ghost is-sm', href: outGalleryUrl, target: '_blank', rel: 'noreferrer' }, '预览画廊') : null,
                  h(Btn, { label: '定位文件', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: activeWf.id, selectOutput: true }, '定位成片文件') }))
                : null,
              activeWf.shots && activeWf.shots.length
                ? h('div', { className: 'hc-shot-grid' },
                  activeWf.shots.map((sh) => h(StudioShotCard, { key: activeWf.id + ':' + sh.index + ':' + (sh.framePath || '') + ':' + (sh.audioPath || ''), sh, activeWf, ctx })))
                : null))
          : null,

        // 项目资产库
        workflows.length
          ? (() => {
            const totalProjectBytes = workflows.reduce((acc, w) => acc + (Number(w.diskBytes) || 0), 0)
            const prunableCount = workflows.filter((w) => ['done', 'failed', 'cancelled'].includes(w.status)).length
            return h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-projects' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' },
                  h(Icon, { name: 'layers', size: 15 }),
                  '项目资产库（' + workflows.length + '）'
                  + (totalProjectBytes > 0 ? (' · 共 ' + hubSizeText(totalProjectBytes)) : '')),
                prunableCount > 0
                  ? h('div', { className: 'hc-card-side' },
                    ctx.confirming === 'wf-prune'
                      ? h(React.Fragment, null,
                        h(Btn, { label: '确认清理', kind: 'danger', small: true, 'data-testid': 'dnp-studio-prune-confirm', disabled: ctx.busy, onClick: () => { ctx.setConfirming(''); ctx.post('workflow/prune', {}, '清理已结束项目', () => ctx.refresh(true)) } }),
                        h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: ctx.busy, onClick: () => ctx.setConfirming('') }))
                      : h(Btn, { label: '清理已结束（' + prunableCount + '）', kind: 'ghost', small: true, icon: 'trash', 'data-testid': 'dnp-studio-prune', disabled: ctx.busy, onClick: () => ctx.setConfirming('wf-prune') }))
                  : null),
              h('div', { className: 'hc-card-body hc-project-list' },
                workflows.map((w) => h('div', {
                  key: w.id,
                  className: 'hc-project-row' + (activeWf && activeWf.id === w.id ? ' is-selected' : ''),
                  onClick: () => ctx.setSelectedWfId(w.id),
                },
                  h('div', { className: 'hc-project-main' },
                    h('div', { className: 'hc-project-title' },
                      h(Pill, { tone: w.kind === 'graphic' ? 'info' : 'ok' }, w.kind === 'graphic' ? '图文' : '视频'),
                      h('span', null, w.title || w.prompt)),
                    h('div', { className: 'hc-project-sub' },
                      w.aspect
                      + ' · ' + ((w.shots && w.shots.length) || w.shotCount) + ' 镜'
                      + ' · ' + wfStatusText(w.status)
                      + (Number(w.diskBytes) > 0 ? (' · ' + hubSizeText(w.diskBytes)) : ''))),
                  h('div', { className: 'hc-project-acts', onClick: (e) => e.stopPropagation() },
                    h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: ctx.busy, onClick: () => ctx.post('workflow/open-dir', { id: w.id }, '打开项目目录') }),
                    ctx.confirming === 'wf-del:' + w.id
                      ? h(React.Fragment, null,
                        h(Btn, { label: '确认删除', kind: 'danger', small: true, disabled: ctx.busy, onClick: () => { ctx.setConfirming(''); ctx.post('workflow/delete', { id: w.id }, '删除项目', () => ctx.refresh(true)) } }),
                        h(Btn, { label: '取消', kind: 'ghost', small: true, disabled: ctx.busy, onClick: () => ctx.setConfirming('') }))
                      : h(Btn, { label: '删除', kind: 'ghost', small: true, icon: 'trash', disabled: ctx.busy, onClick: () => ctx.setConfirming('wf-del:' + w.id) }))))))
          })()
          : null,

        // 开放原子 API 卡片
        h('section', { className: 'hc-card', 'data-testid': 'dnp-studio-apis' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'network', size: 15 }), '开放原子接口（外部随时直调，分卡自动礼让）'),
            h('div', { className: 'hc-card-side' },
              h(Btn, { label: '测试生图', kind: 'secondary', small: true, icon: 'spark', disabled: ctx.busy, onClick: () => ctx.post('media/image/test', { prompt: '燧心 Hearthcore 开放原子生图测试卡片' }, '测试生图接口') }))),
          h('div', { className: 'hc-card-body hc-api-grid' },
            [
              { method: 'POST', path: '/v1/audio/speech', desc: '语音合成 / 语音克隆（ONNX TTS）' },
              { method: 'POST', path: '/v1/audio/transcriptions', desc: '本地语音识别（SenseVoice ASR）' },
              { method: 'POST', path: '/v1/images/generations', desc: '独立生图（sd-cpp / 远程 / 卡片）' },
              { method: 'POST', path: '/v1/videos/generations', desc: '独立生视频 / 异步任务' },
              { method: 'GET', path: '/v1/scheduler/status', desc: '分卡显存/内存租约与队列' },
              { method: 'POST', path: '/v1/workflows/run', desc: '外部一键触发完整工作流' },
            ].map((ep) => h('div', { key: ep.path, className: 'hc-api-item' },
              h('span', { className: 'hc-api-method' }, ep.method),
              h('code', null, ep.path),
              h('span', { className: 'hc-api-desc' }, ep.desc))))))
    }

    /* -------------------------------------------------- V4 Primary Views --- */
    function renderOverviewView(ctx) {
      const {
        state, view, c, rt, slots, slotReadyCount, busy, conflict, pending,
        startBlockReason, stopBlockReason, visibleModes, currentBackend,
        startSelected, stopRuntime, refresh, requestSwitch, post, setModals,
        multiSlots, goto, apiBase, copyAddress, confirming, setConfirming,
        inference,
      } = ctx

      const unifiedSlots = mergeSlots(slots, c.slots).filter((x) => x && x.enabled !== false)
      const unifiedReadyCount = unifiedSlots.filter((x) => x && x.ready === true).length
      const canStop = unifiedSlots.some((x) => x && (x.ready || x.pid)) || view.key === 'running' || view.key === 'warm'
      const notReady = unifiedSlots.filter((x) => x && x.ready !== true && x.enabled !== false)
      const hasActivity = !!pending || !state || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'
      const liveNow = view.live || view.key === 'starting' || view.key === 'switching' || view.key === 'stopping'

      const displayReadyCount = Math.max(slotReadyCount, unifiedReadyCount)
      const runtimePaused = c && c.runtimeEnabled === false
      const heroTitle = !state ? '正在读取本地推理状态'
        : runtimePaused ? '按需推理已暂停'
          : view.key === 'running' ? (displayReadyCount > 0 ? ('已有 ' + displayReadyCount + ' 个模型运行中') : '推理服务已就绪')
            : view.key === 'warm' ? '推理引擎待命中'
              : view.key === 'starting' ? '正在加载本地模型'
                : view.key === 'switching' ? '正在切换运行框架'
                  : view.key === 'stopping' ? '正在停止推理服务'
                    : view.key === 'error' ? '最近一次推理请求异常'
                      : '按需待命中'

      const heroDesc = !state ? '首次打开正在枚举本机硬件与模型，几秒后自动就绪。'
        : runtimePaused ? '已关闭自动拉起，点击右侧「恢复按需服务」后将随请求自动加载模型。'
          : view.key === 'running' ? '所有就绪模型正通过统一 OpenAI 兼容端点分流，空闲后将按 CD 自动卸载释放显存。'
            : view.key === 'warm' ? '收到请求即自动加载权重，无调用时自动回收显存。'
              : view.key === 'starting' ? '首次加载大模型通常需要 30–90 秒，请稍候。'
                : view.key === 'error' ? '可前往「诊断」查看服务端返回原因与最近日志。'
                  : (slots.length ? '无需手动启动，发起调用时自动加载模型，空闲后自动卸载释放显存。' : '点击下方「添加模型」挂载你的第一个本地模型。')

      // 把 runtime slots 与 /slots 的别名、能力、空闲 CD 合为统一模型卡数据
      const metaById = new Map((multiSlots || []).map((ms) => [ms.id, ms]))
      const roleColorName = (r) => ({ chat: '工具对话', vision: '多模态识别', translate: '文本翻译', memory: '向量检索', organize: '文本整理' }[r] || r || '通用模型')
      const slotCardState = (x) => {
        if (!x) return 'idle'
        if (x.ready) return 'ok'
        if (x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0) return 'warn'
        if (x.lastError) return 'err'
        return 'idle'
      }

      const diagnoseSlotError = (lastError) => {
        if (!lastError || !lastError.message) return null
        const msg = String(lastError.message || '')
        const status = Number(lastError.status) || 0
        if (status === 507 || /out of memory|\boom\b|cuda.*alloc|hip.*alloc|vulkan.*memory|显存不足/i.test(msg)) {
          return { kind: 'oom', text: '显存不足：建议减小上下文长度或增加 CPU 卸载', action: 'args', actionLabel: '调整参数' }
        }
        if (/tokenizer/i.test(msg)) {
          return { kind: 'model', text: '缺少分词器（tokenizer）文件：请在模型文件同级目录放入 tokenizer 文件夹', action: 'diag', actionLabel: '查看诊断' }
        }
        if (/\bdll\b|cublas|cudart|rocblas|vulkan-1|not found|找不到/i.test(msg)) {
          return { kind: 'deps', text: '运行环境缺少依赖或驱动组件', action: 'models', actionLabel: '检查引擎' }
        }
        return { kind: 'other', text: msg.slice(0, 160), action: 'diag', actionLabel: '查看诊断' }
      }

      const renderWorkbenchCard = (item, idx) => h('article', {
        key: item.key,
        className: 'hc-model-card' + (item.isBusy ? ' is-busy' : '') + (item.pinned ? ' is-pinned' : ''),
        style: { animationDelay: (Math.min(idx, 8) * 0.04) + 's' },
        'data-role': item.role,
        'data-state': item.state,
        'data-busy': item.isBusy ? '1' : undefined,
        'data-testid': item.testid,
      },
      h('div', { className: 'hc-mc-head' },
        h('div', { className: 'hc-mc-badges' },
          h(StatusDot, { tone: item.state, live: item.state === 'ok' || item.isBusy }),
          h('span', { className: 'hc-role-badge', 'data-testid': item.roleTestId || undefined }, item.roleLabel),
          h('span', { className: 'hc-alias-chip', title: 'API 调用名：' + item.alias }, item.alias),
          item.runningEq ? h('span', { className: 'hc-eq', 'aria-label': '推理中' }, h('i'), h('i'), h('i')) : null),
        h('div', { className: 'hc-mc-head-right' },
          h('span', { className: 'hc-mc-state-pill is-' + item.stateTone }, item.stateText),
          h('button', {
            type: 'button', className: 'hc-pin-btn', 'aria-pressed': item.pinned,
            'data-testid': item.pinTestId || undefined,
            title: item.pinned ? '已设为常驻（空闲时不回收）' : '点击设为常驻（空闲时不回收）',
            disabled: busy || conflict,
            onClick: item.onPin,
          }, h(Icon, { name: 'pin', size: 11 }), item.pinned ? '常驻 ON' : '常驻 OFF'))),
      h('div', { className: 'hc-mc-title-block' },
        h('div', { className: 'hc-mc-name', title: item.title }, item.name),
        h('div', { className: 'hc-mc-spec-bar' },
          h('span', { className: 'hc-mc-spec-item is-strong', 'data-testid': item.frameTestId || undefined }, item.frameShort),
          item.specTag ? h('span', { className: 'hc-mc-spec-item' }, item.specTag) : null,
          item.deviceTag ? h('span', { className: 'hc-mc-spec-item' + (item.deviceTag.tone === 'warn' ? ' is-warn' : '') }, item.deviceTag.text) : null,
          (item.extraTags || []).map((t, ti) => h('span', { key: ti, className: 'hc-mc-spec-item' }, t.text)))),
      item.tasks.length
        ? h('div', { className: 'hc-mc-tasks' },
          item.tasks.slice(0, 4).map((t) => h('span', { key: t, className: 'hc-cap-chip' }, item.taskLabel(t))),
          item.tasks.length > 4 ? h('span', { className: 'hc-cap-chip is-more' }, '+' + (item.tasks.length - 4)) : null)
        : null,
      (() => {
        if (item.state === 'ok' || !item.lastError) return null
        const diag = diagnoseSlotError(item.lastError)
        if (!diag) return null
        return h('div', {
          'data-testid': 'dnp-slot-error',
          className: 'hc-mc-err',
          title: String(item.lastError.message || ''),
        },
        h('span', { className: 'hc-mc-err-text' }, diag.text),
        h(Btn, {
          label: diag.actionLabel, kind: 'ghost', small: true,
          onClick: () => {
            if (diag.action === 'args') item.onArgs()
            else if (diag.action === 'models' && ctx.goto) ctx.goto('models')
            else if (ctx.goto) ctx.goto('diag')
          },
        }))
      })(),
      h('div', { className: 'hc-mc-foot' },
        h('div', { className: 'hc-mc-actions' },
          h(Btn, { label: '参数', kind: 'ghost', small: true, icon: 'sliders', disabled: busy || conflict, onClick: item.onArgs }),
          h(Btn, { label: item.idleMin ? ('CD ' + item.idleMin + 'm') : '无 CD', kind: 'ghost', small: true, icon: 'clock', disabled: busy || conflict, onClick: item.onIdle }),
          h(Btn, { label: '框架', kind: 'ghost', small: true, icon: 'cpu', 'data-testid': item.backendTestId, disabled: busy || conflict, onClick: item.onBackend }),
          h(Btn, { label: '能力', kind: 'ghost', small: true, icon: 'spark', 'data-testid': item.roleEditTestId || undefined, disabled: busy || conflict, onClick: item.onTasks }),
          h(Btn, { label: '改名', kind: 'ghost', small: true, icon: 'edit', disabled: busy || conflict, onClick: item.onRename })),
        h('div', { className: 'hc-mc-life' },
          h(Btn, { label: '释放', kind: 'ghost', small: true, icon: 'stop', title: item.evictTitle, disabled: item.evictDisabled, onClick: item.onEvict }),
          confirming === item.removeKey
            ? h(React.Fragment, null,
              h(Btn, { label: '确认', kind: 'danger', small: true, disabled: busy, onClick: () => { setConfirming(''); item.onRemove() } }),
              h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
            : h(Btn, { icon: 'trash', iconOnly: true, kind: 'ghost', small: true, title: item.removeTitle, disabled: busy || conflict, onClick: () => setConfirming(item.removeKey) }))))

      const physGpus = extractPhysGpus(ctx.health, ctx.backends)
      const schedGpus = (state && state.scheduler && Array.isArray(state.scheduler.gpus)) ? state.scheduler.gpus : []
      const allGpus = physGpus.length ? physGpus : schedGpus
      const deviceTagFor = (opts) => resolveModelDeviceTag({
        ...opts,
        preferredGpu: c && c.preferredGpu,
        computeBase: c && c.computeBase,
        gpus: allGpus,
        physGpus,
        backends: ctx.backends,
      })

      const workbenchItems = unifiedSlots.map((x) => {
        const cfgSlot = (c.slots || []).find((sl) => sl && sl.id === x.id) || {}
        const ms = metaById.get(x.id) || {}
        const role = String(x.role || cfgSlot.role || ms.role || 'chat')
        const alias = String(ms.callAs || ms.alias || cfgSlot.alias || role || x.id)
        const name = (String(x.backend || '').startsWith('strata') && x.name) ? String(x.name) : (modelLeaf(x.model) || modelLeaf(cfgSlot.model) || x.id)
        const pinned = x.keepLoaded !== undefined ? x.keepLoaded === true : !!cfgSlot.keepLoaded
        const isBusyNow = !!(x.starting || slotLoadState(x) === 'loading' || (Number(x.busy) || 0) > 0)
        const st = slotCardState(x)
        const frameShort = ((modeOf(x.backend) || {}).short || String(x.backend || '—'))
        const tasks = Array.isArray(ms.tasks) ? ms.tasks : (Array.isArray(cfgSlot.tasks) ? cfgSlot.tasks : [])
        const idleMin = cfgSlot.idleSec != null ? Math.round((Number(cfgSlot.idleSec) || 0) / 60) : (ms.idleSec != null ? Math.round((Number(ms.idleSec) || 0) / 60) : 5)
        const ctxK = ms.contextWindow ? Math.round(ms.contextWindow / 1024) + 'K' : (cfgSlot.contextWindow ? Math.round(cfgSlot.contextWindow / 1024) + 'K' : '')

        return {
          key: x.id,
          testid: 'dnp-slot-' + x.id,
          roleTestId: 'dnp-slot-role-' + x.id,
          pinTestId: 'dnp-slot-pin-' + x.id,
          frameTestId: 'dnp-slot-frame-' + x.id,
          backendTestId: 'dnp-slot-backend-' + x.id,
          roleEditTestId: 'dnp-role-edit-' + x.id,
          role,
          roleLabel: roleColorName(role),
          alias,
          name,
          title: String(x.model || name),
          state: st,
          stateTone: st === 'ok' ? 'ok' : (isBusyNow ? 'info' : 'neutral'),
          stateText: slotStateText(x),
          isBusy: isBusyNow,
          runningEq: (Number(x.busy) || 0) > 0,
          pinned,
          frameShort,
          deviceTag: deviceTagFor({
            runtimeDevice: x.device,
            cpuOnly: !!(x.cpuOnly || cfgSlot.cpuOnly),
            backend: x.backend || cfgSlot.backend || currentBackend,
            devicePref: cfgSlot.device,
          }),
          specTag: ctxK ? (ctxK + ' 上下文') : '',
          extraTags: x.via === 'router' ? [{ tone: 'neutral', text: '共享' }] : [],
          tasks,
          taskLabel: taskLabelShort,
          idleMin,
          lastError: x.lastError || null,
          onPin: () => post('slot/keep', { id: x.id, on: !pinned }, '常驻 ' + x.id, () => refresh()),
          onArgs: () => setModals((m) => ({
            ...m,
            args: {
              id: x.id, name, backend: x.backend || currentBackend, mode: 'gui',
              disableMmproj: !!cfgSlot.disableMmproj,
              disableMtp: !!cfgSlot.disableMtp,
              mmproj: String(cfgSlot.mmproj || ''),
              mtp: String(cfgSlot.mtp || ''),
              availableMmproj: String(cfgSlot.availableMmproj || cfgSlot.mmproj || ''),
              availableMtp: String(cfgSlot.availableMtp || cfgSlot.mtp || ''),
              modelLimits: cfgSlot.modelLimits && typeof cfgSlot.modelLimits === 'object' ? { ...cfgSlot.modelLimits } : null,
              mtpParamsOpen: !!(cfgSlot.availableMtp || cfgSlot.mtp) && !cfgSlot.disableMtp,
              params: { ...(cfgSlot.preset || {}) },
              raw: Array.isArray(cfgSlot.extraArgs)
                ? cfgSlot.extraArgs.map((a) => {
                  const s = String(a)
                  return /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s
                }).join(' ')
                : '',
            },
          })),
          onIdle: () => setModals((m) => ({ ...m, idle: { id: x.id, name, minutes: idleMin } })),
          onBackend: () => setModals((m) => ({
            ...m,
            slotBackend: {
              id: x.id,
              name,
              model: String(x.model || cfgSlot.model || ''),
              backend: String(cfgSlot.backend || x.backend || currentBackend || 'llamacpp-vulkan'),
            },
          })),
          onTasks: () => setModals((m) => ({ ...m, tasks: { id: x.id, name, tasks: tasks.slice() } })),
          onRename: () => setModals((m) => ({ ...m, rename: { id: x.id, alias } })),
          evictDisabled: busy || conflict || (st !== 'ok' && !isBusyNow),
          evictTitle: '卸载此模型并释放显存',
          onEvict: () => post('slot/evict', { id: x.id, confirm: true }, '释放 ' + x.id, () => { refresh(true); ctx.refreshMultiSlots() }),
          removeKey: 'rm:' + x.id,
          removeTitle: '移除模型槽位',
          onRemove: () => post('slot/remove', { id: x.id }, '移除模型', () => { refresh(); ctx.refreshMultiSlots() }),
        }
      })

      if (ctx.tts && ctx.tts.enabled && ctx.tts.activeModel) {
        const ttsCfg = c.tts || {}
        const ttsAlias = String(ttsCfg.alias || 'tts').trim() || 'tts'
        const ttsPinned = !!ttsCfg.keepLoaded
        const ttsIdleMin = ttsCfg.idleSec != null ? Math.round((Number(ttsCfg.idleSec) || 0) / 60) : 5
        const ttsTasks = Array.isArray(ttsCfg.tasks) && ttsCfg.tasks.length ? ttsCfg.tasks : ['tts', 'voice-clone']
        const ttsTaskLabel = (t) => ({ tts: '语音合成', 'voice-clone': '原声克隆', 'cross-lingual': '跨语种配音', streaming: '实时流式' }[t] || t)
        const ttsState = ctx.tts.state === 'ready' ? 'ok' : (ctx.tts.state === 'standby' ? 'idle' : 'warn')
        const ttsName = ctx.tts.activeModel.name || ctx.tts.activeModel.id
        const ttsSrK = ttsCfg.sampleRate ? Math.round(Number(ttsCfg.sampleRate) / 1000) + 'K' : '24K'
        workbenchItems.push({
          key: 'tts-workbench-card',
          testid: 'dnp-tts-workbench-card',
          backendTestId: 'dnp-slot-backend-tts',
          role: 'tts',
          roleLabel: '语音克隆',
          alias: ttsAlias,
          name: ttsName,
          title: ttsName,
          state: ttsState,
          stateTone: ttsState === 'ok' ? 'ok' : (ttsState === 'warn' ? 'warn' : 'neutral'),
          stateText: ctx.tts.state === 'ready' ? '运行中' : (ctx.tts.state === 'standby' ? '未加载' : '待安装'),
          isBusy: false,
          runningEq: false,
          pinned: ttsPinned,
          frameShort: 'ONNX TTS',
          deviceTag: deviceTagFor({
            resolvedLabel: ctx.tts.resolvedDevice && ctx.tts.resolvedDevice.label,
            cpuOnly: String(ttsCfg.provider || '').toLowerCase() === 'cpu',
            backend: ttsCfg.provider || currentBackend,
            devicePref: ttsCfg.deviceId != null ? String(ttsCfg.deviceId) : '',
          }),
          specTag: ttsSrK + 'Hz',
          extraTags: [],
          tasks: ttsTasks,
          taskLabel: ttsTaskLabel,
          idleMin: ttsIdleMin,
          onPin: () => post('config', { patch: { tts: { ...ttsCfg, keepLoaded: !ttsPinned } } }, '常驻 ' + ttsAlias, () => refresh(true)),
          onArgs: () => setModals((m) => ({
            ...m,
            args: {
              id: 'tts', isTts: true, name: ttsName, backend: 'onnx-tts',
              ttsParams: {
                speed: ttsCfg.speed != null ? String(ttsCfg.speed) : '1.0',
                sampleRate: ttsCfg.sampleRate != null ? String(ttsCfg.sampleRate) : '24000',
                provider: String(ttsCfg.provider || 'auto'),
                deviceId: String(ttsCfg.deviceId == null ? '' : ttsCfg.deviceId),
              },
            },
          })),
          onIdle: () => setModals((m) => ({ ...m, idle: { id: 'tts', isTts: true, name: ttsName, minutes: ttsIdleMin } })),
          onBackend: () => setModals((m) => ({
            ...m,
            slotBackend: {
              id: 'tts',
              isTts: true,
              name: ttsName,
              model: String(ttsCfg.model || ''),
              backend: String(ttsCfg.provider || 'auto'),
            },
          })),
          onTasks: () => setModals((m) => ({ ...m, tasks: { id: 'tts', isTts: true, name: ttsName, tasks: ttsTasks.slice() } })),
          onRename: () => setModals((m) => ({ ...m, rename: { id: 'tts', isTts: true, alias: ttsAlias } })),
          evictDisabled: busy || !ctx.tts.running,
          evictTitle: '卸载 TTS 模型并释放显存',
          onEvict: () => post('tts/stop', {}, '释放语音模型', () => refresh(true)),
          removeKey: 'rm:tts',
          removeTitle: '从工作台移除',
          onRemove: () => post('config', { patch: { tts: { ...ttsCfg, enabled: false } } }, '移除语音模型', () => refresh(true)),
        })
      }

      return h('div', { className: 'hc-view', 'data-screen': 'home' },
        // 1. 顶部融合指挥舱：按需状态 + 推理管线 + 实时遥测一体面板
        h('section', { className: 'hc-launchpad hc-command-deck' + (liveNow ? ' is-live' : '') + (runtimePaused ? ' is-paused' : ''), 'data-testid': 'dnp-start-card', 'aria-label': '推理服务状态与实时遥测', 'aria-busy': hasActivity ? 'true' : undefined },
          hasActivity ? h('div', { className: 'hc-activity', role: 'progressbar', 'aria-label': heroTitle }, h('i', null)) : h('div', { className: 'hc-aurora', 'aria-hidden': 'true' }),
          h('div', { className: 'hc-ambient', 'aria-hidden': 'true' }),
          h('div', { className: 'hc-deck-head' },
            h('div', { className: 'hc-deck-head-left' },
              h('div', { className: 'hc-launch-top' },
                h(Pill, { tone: runtimePaused ? 'warn' : (view.tone || 'idle'), dot: true, 'data-testid': 'dnp-status-pill' },
                  h('span', { 'data-testid': 'dnp-status-text', role: 'status', 'aria-live': 'polite' }, runtimePaused ? '按需已暂停' : view.text)),
                h(StageRail, { stage: view.stage })),
              h('div', { className: 'hc-launch-main' },
                h('h2', { className: 'hc-launch-title' }, heroTitle),
                h('p', { className: 'hc-launch-desc' }, heroDesc))),
            h('div', { className: 'hc-launch-actions hc-deck-actions' },
              runtimePaused
                ? h(Btn, {
                  label: pending === '恢复按需服务' ? '恢复中…' : '恢复按需服务',
                  kind: 'primary', icon: 'play', loading: pending === '恢复按需服务',
                  'data-testid': 'dnp-resume-btn',
                  disabled: busy || conflict,
                  onClick: () => post('runtime/start', {}, '恢复按需服务', () => { refresh(true); ctx.refreshMultiSlots() }),
                })
                : null,
              canStop
                ? h(Btn, {
                  label: pending === '停止推理' ? '停止中…' : '停止服务',
                  kind: 'secondary', icon: 'stop',
                  'data-testid': 'dnp-stop-btn',
                  disabled: !!stopBlockReason || busy || conflict, onClick: stopRuntime,
                })
                : null,
              slotReadyCount > 0 && !busy
                ? (confirming === 'evict-home'
                  ? h(React.Fragment, null,
                    h(Btn, { label: '确认释放显存', kind: 'danger', small: true, 'data-testid': 'dnp-overview-evict-confirm', disabled: busy || conflict, onClick: () => { setConfirming(''); post('slot/evict', {}, '释放显存', () => { refresh(true); ctx.refreshMultiSlots() }) } }),
                    h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                  : h(Btn, { label: '释放显存', kind: 'ghost', icon: 'trash', 'data-testid': 'dnp-overview-evict', disabled: busy || conflict, onClick: () => setConfirming('evict-home') }))
                : null,
              h(Btn, { label: '刷新', kind: 'ghost', icon: 'refresh', 'data-testid': 'dnp-refresh-btn', disabled: busy, onClick: () => refresh(true) }),
              h(Btn, { label: '模型库', kind: 'ghost', icon: 'layers', onClick: () => goto('models') }))),
          h(ConsoleCard, {
            embedded: true,
            view,
            slots,
            c,
            rt,
            backendId: inference.selected || c.backendPref,
            scheduler: state && state.scheduler,
            health: ctx.health,
            backends: ctx.backends,
            conflict,
            goto,
          })),

        // 2. 统一分层运行池（紧接顶部指挥舱下方，仅展示当前基底兼容设备与内存）
        renderSchedulerStrip(ctx),

        // 3. 统一交互式模型工作台
        h('section', { 'aria-label': '模型工作台' },
          h('div', { className: 'hc-sect-head', style: { marginBottom: 12 } },
            h('div', { className: 'hc-sect-title-row' },
              h('h3', { className: 'hc-sect-title' }, '模型工作台'),
              h(Pill, { tone: unifiedReadyCount ? 'ok' : 'neutral' }, unifiedReadyCount + ' / ' + unifiedSlots.length + ' 已就绪'),
              h('span', { className: 'hc-sect-sub' }, '统一工作台 · 调用时自动拉起对应框架')),
            h('div', { className: 'hc-sect-actions' },
              h(Btn, {
                label: '添加模型', kind: 'primary', small: true, icon: 'plus',
                'data-testid': 'dnp-open-add-slot',
                disabled: busy || conflict,
                onClick: () => setModals((m) => ({ ...m, addSlot: { role: 'chat', backend: currentBackend, model: '', device: '' } })),
              }))),
          (ctx.s && ctx.s.autopilot && ctx.s.autopilot.running)
            ? h('div', { className: 'hc-card', style: { marginBottom: 12 }, 'data-testid': 'dnp-autopilot-progress' },
              h('div', { className: 'hc-card-body' },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12.5 } },
                  h('strong', null, ctx.s.autopilot.phaseLabel || '正在后台准备模型…'),
                  h('span', { className: 'hc-mono' }, (ctx.s.autopilot.percent != null ? ctx.s.autopilot.percent + '%' : '进行中'))),
                h('div', { className: 'hc-progress' },
                  h('i', { style: { width: (Number(ctx.s.autopilot.percent) || 15) + '%' } }))))
            : null,
          workbenchItems.length
            ? h('div', { className: 'hc-model-grid', role: 'list' }, workbenchItems.map(renderWorkbenchCard))
            : h('div', { className: 'hc-empty' },
              h('div', null, '工作台还没有挂载模型。点击右上「添加模型」或前往模型库下载。'),
              h(Btn, { label: '添加第一个模型', kind: 'primary', icon: 'plus', disabled: busy || conflict, onClick: () => setModals((m) => ({ ...m, addSlot: { role: 'chat', backend: currentBackend, model: '', device: '' } })) }))))
    }

    function taskLabelShort(id) {
      return {
        chat: '对话', vision: '识图', caption: '图说', vqa: '图问',
        translate: '翻译', 'image-translate': '图译',
        transcribe: '转写', asr: '转写', tts: '语音', 'voice-clone': '声纹',
        embedding: '检索', rerank: '重排', ocr: 'OCR',
        layout: '版面', 'parse-layout': '版面解析',
        summarize: '摘要', organize: '整理', extract: '抽取', classify: '分类',
        code: '代码', reason: '推理',
      }[id] || id
    }

    function renderModelsView(ctx) {
      const {
        modelPane, setModelPane, busy, conflict, allModels, currentBackend,
        hubQuery, setHubQuery, hubResults, hubSearching, searchHub, openHubRepo,
        updates, installRuntime, openInstallPicker, refresh, post, setModals,
        backends, strataUpdate, confirming, setConfirming,
      } = ctx

      const hotWords = ['Qwen3', 'DeepSeek', 'Gemma', 'Embedding', 'OCR', 'Translate']
      const cCfg = (ctx.s && ctx.s.config) || {}
      const llamaItem = ((updates && updates.items) || []).find((x) => x && x.id === 'llamacpp')
      const flmItem = ((updates && updates.items) || []).find((x) => x && x.id === 'flm')
      const strataUp = (updates && updates.strata) || null
      const su = strataUpdateDisplay(strataUpdate)
      const sdUp = (updates && updates.sd) || null
      const ttsUp = (updates && updates.tts) || null
      const sdInfo = (ctx.s && ctx.s.sd) || null
      const sdJob = (ctx.s && ctx.s.sdUpdate) || null
      const sdRunning = !!(sdJob && sdJob.state === 'running')
      const ttsInst = (ctx.tts && ctx.tts.install) || { state: 'idle' }
      const ttsReady = !!(ctx.tts && ctx.tts.runtime && ctx.tts.runtime.available)
      const ttsRunning = ttsInst.state === 'running'
      const ogaJob = (ctx.s && ctx.s.ogaSetup) || null
      const ogaRunning = !!(ogaJob && (ogaJob.status === 'running' || ogaJob.running || ogaJob.state === 'running'))
      const ogaFailed = !!(ogaJob && (ogaJob.status === 'failed' || ogaJob.state === 'error' || ogaJob.error))
      const ogaInf = (ctx.s && ctx.s.inference) || {}
      const ogaOpt = Array.isArray(ogaInf.options) ? ogaInf.options.find((o) => o && o.id === 'amd-hybrid') : null
      const ogaMeta = ogaInf.oga || null
      const ogaReady = !!(
        (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
        || (ogaMeta && (ogaMeta.installed || ogaMeta.available || ogaMeta.ready))
        || (ctx.s && ctx.s.hybrid && ctx.s.hybrid.available)
        || ((backends && backends.list) || []).some((b) => b && b.id === 'amd-hybrid' && b.installed)
      )
      const flmInstalled = ((backends && backends.list) || []).some((b) => b && b.id === 'flm' && b.installed)
      const llamaInstalled = ((backends && backends.list) || []).some((b) => b && String(b.id || '').startsWith('llamacpp-') && b.installed)
      const strataInstalled = !!(backends && backends.strata && backends.strata.available)
      const sdInstalled = !!(sdInfo && sdInfo.available)
      const ttsModelCount = (ctx.tts && Array.isArray(ctx.tts.models)) ? ctx.tts.models.length : 0

      const upProg = (updates && updates.progress && typeof updates.progress === 'object') ? updates.progress : null
      const llamaUpProg = (upProg && upProg.id === 'llamacpp') ? upProg : null
      const flmUpProg = (upProg && upProg.id === 'flm') ? upProg : null
      const llamaUpRunning = !!(llamaUpProg && llamaUpProg.state === 'running')
      const flmUpRunning = !!(flmUpProg && flmUpProg.state === 'running')
      const dlJob = (backends && backends.download && backends.download.runtime) ? backends.download : null
      const llamaDlJob = (dlJob && String(dlJob.runtime || '').startsWith('llamacpp-')) ? dlJob : null
      const flmDlJob = (dlJob && dlJob.runtime === 'flm') ? dlJob : null
      const llamaRunning = !!(llamaDlJob && llamaDlJob.state === 'running') || llamaUpRunning
      const flmRunning = !!(flmDlJob && flmDlJob.state === 'running') || flmUpRunning
      const fmtTransferRate = (bps) => {
        const n = Number(bps) || 0
        if (n <= 0) return ''
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB/s'
        if (n >= 1024) return (n / 1024).toFixed(0) + ' KB/s'
        return Math.round(n) + ' B/s'
      }
      const fmtTransferEta = (got, total, speed) => {
        const g = Number(got) || 0
        const t = Number(total) || 0
        const sp = Number(speed) || 0
        if (sp <= 0 || t <= g) return ''
        const sec = Math.ceil((t - g) / sp)
        if (sec >= 3600) return '剩余约 ' + Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分'
        if (sec >= 60) return '剩余约 ' + Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒'
        return '剩余约 ' + sec + ' 秒'
      }
      const renderRuntimeProgress = (info, testId) => {
        if (!info) return null
        const pct = typeof info.percent === 'number' && Number.isFinite(info.percent)
          ? Math.max(0, Math.min(100, Math.round(info.percent)))
          : null
        const got = Number(info.got) || 0
        const total = Number(info.total) || 0
        const speed = Number(info.speed) || 0
        const rateTxt = fmtTransferRate(speed)
        const sizeTxt = got > 0
          ? (hubSizeText(got) + (total > 0 ? (' / ' + hubSizeText(total)) : ''))
          : ''
        const etaTxt = fmtTransferEta(got, total, speed)
        const metaParts = []
        if (rateTxt) metaParts.push(rateTxt)
        if (sizeTxt) metaParts.push(sizeTxt)
        if (etaTxt) metaParts.push(etaTxt)
        if (pct != null) metaParts.push(pct + '%')
        const stageText = String(info.phaseLabel || info.runningLabel || '正在处理…')
          .replace(/[（:]\s*\d+%\s*）?\s*$/, '')
          .replace(/：\s*\d+%\s*$/, '')
          .trim() || '正在处理…'
        const lineText = String(info.line || '').trim()
        const isDupDlLine = /^downloading\s+(?:the\s+)?(?:engine|Control)\b.*\d+%/i.test(lineText)
        const showLine = lineText && !isDupDlLine && !stageText.includes(lineText) && lineText !== sizeTxt
        const noByteHint = (got <= 0 && total <= 0 && pct != null && /^下载/.test(stageText))
          ? '该引擎仅上报百分比（未返回大小/速度）'
          : ''
        return h('div', { style: { marginTop: 8, width: '100%' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
            h('span', { className: 'hc-form-hint', style: { margin: 0 } }, stageText),
            metaParts.length
              ? h('span', {
                className: 'hc-form-hint is-mono',
                style: { margin: 0, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
              }, metaParts.join(' · '))
              : null),
          h('div', {
            className: 'hc-progress' + (pct == null ? ' is-indet' : ''),
            style: { marginTop: 6, width: '100%' },
            'data-testid': testId || undefined,
          }, h('i', { style: pct != null ? { width: pct + '%' } : undefined })),
          (noByteHint || showLine)
            ? h('div', { className: 'hc-form-hint', style: { marginTop: 4, opacity: 0.78, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, noByteHint || lineText)
            : null)
      }

      const normDlJob = (job, fallbackLabel) => job ? {
        state: job.state,
        phaseLabel: job.phaseLabel || fallbackLabel || '',
        percent: job.percent != null ? job.percent : (job.total > 0 ? Math.min(100, Math.round((Number(job.got) / Number(job.total)) * 100)) : null),
        got: Number(job.got) || 0,
        total: Number(job.total) || 0,
        speed: Number(job.speed) || 0,
        line: job.line || '',
        error: job.error || job.reason || '',
      } : null

      const familyItems = [
        {
          id: 'flm', category: 'llm', badge: 'NPU', name: 'FastFlowLM', desc: 'AMD Ryzen AI NPU 专属低功耗推理引擎',
          installed: flmInstalled,
          job: normDlJob(flmDlJob, flmRunning ? '正在下载 FastFlowLM…' : ''),
          variants: flmInstalled ? [{ key: 'flm', label: 'FastFlowLM', route: 'runtime/remove', body: { id: 'flm' } }] : [],
          actionLabel: flmRunning ? '安装中…' : (flmInstalled ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || flmRunning,
          onAction: () => installRuntime('flm'),
        },
        {
          id: 'llamacpp', category: 'llm', badge: 'LLM', name: 'llama.cpp', desc: '通用 GGUF 推理引擎（Vulkan / ROCm / CUDA）',
          installed: llamaInstalled,
          job: normDlJob(llamaDlJob, llamaRunning ? ('正在下载 ' + (llamaDlJob ? llamaDlJob.runtime : 'llama.cpp') + '…') : ''),
          variants: ((backends && backends.list) || [])
            .filter((b) => b && String(b.id || '').startsWith('llamacpp-') && b.installed)
            .map((b) => ({
              key: b.id,
              label: b.label || String(b.id).replace(/^llamacpp-/, '').toUpperCase(),
              route: 'runtime/remove',
              body: { id: b.id },
            })),
          actionLabel: llamaRunning ? '安装中…' : (llamaInstalled ? '安装其他版本' : '安装'),
          actionDisabled: busy || conflict || llamaRunning,
          onAction: () => openInstallPicker('llamacpp'),
        },
        {
          id: 'strata', category: 'llm', badge: 'MoE', name: 'Strata', desc: '稀疏 MoE 高速推理引擎（Qwen4 / Flash）',
          installed: strataInstalled,
          job: strataUpdate ? {
            state: strataUpdate.state,
            phaseLabel: strataUpdate.phaseLabel || su.label || '正在安装 Strata…',
            percent: su.percent,
            got: Number(strataUpdate.got) || 0,
            total: Number(strataUpdate.total) || 0,
            speed: Number(strataUpdate.speed) || 0,
            line: strataUpdate.line || '',
            error: su.error || strataUpdate.error || '',
          } : null,
          variants: strataInstalled
            ? ((Array.isArray(cCfg.strataInstalledBackends) && cCfg.strataInstalledBackends.length)
              ? cCfg.strataInstalledBackends.map((v) => ({
                key: v,
                label: 'Strata ' + String(v).replace(/^strata-/, '').toUpperCase() + (backends && backends.strata && backends.strata.version ? (' · ' + backends.strata.version) : ''),
                route: 'strata/remove',
                body: { variant: v },
              }))
              : [{
                key: 'strata',
                label: 'Strata Terminal' + (backends && backends.strata && backends.strata.version ? (' · ' + backends.strata.version) : ''),
                route: 'strata/remove',
                body: { variant: 'strata' },
              }])
            : [],
          actionLabel: su.running ? '安装中…' : (strataInstalled ? '安装其他版本' : '安装'),
          actionTestId: 'dnp-runtime-install-other-strata',
          actionDisabled: busy || conflict || su.running,
          onAction: () => openInstallPicker('strata'),
        },
        {
          id: 'sd-cpp', category: 'media', badge: 'Media', name: 'stable-diffusion.cpp', desc: '本地图像与视频扩散引擎（CUDA / Vulkan / ROCm / CPU）',
          installed: sdInstalled,
          job: normDlJob(sdJob, '正在安装 stable-diffusion.cpp…'),
          variants: ((sdInfo && Array.isArray(sdInfo.installedVariants)) ? sdInfo.installedVariants : []).map((v) => ({
            key: v.variant,
            label: String(v.variant).replace(/^sd-cpp-/, '').toUpperCase() + (v.version ? (' · ' + v.version) : ''),
            route: 'sd/remove',
            body: { variant: v.variant },
          })),
          actionLabel: sdRunning ? '安装中…' : (sdInstalled ? '安装其他版本' : '安装'),
          actionTestId: 'dnp-runtime-install-other-sd',
          actionDisabled: busy || conflict || sdRunning,
          onAction: () => openInstallPicker('sd-cpp'),
        },
        {
          id: 'amd-hybrid', category: 'llm', badge: 'Hybrid', name: 'AMD OGA 混合', desc: 'NPU 预填充 + iGPU 解码混合推理引擎',
          installed: ogaReady,
          job: ogaJob && (ogaRunning || ogaFailed) ? (() => {
            const activeStep = Array.isArray(ogaJob.steps) ? ogaJob.steps.find((st) => st && st.id === ogaJob.current) : null
            const lastTail = Array.isArray(ogaJob.tail) && ogaJob.tail.length ? String(ogaJob.tail[ogaJob.tail.length - 1] || '') : ''
            return {
              state: ogaRunning ? 'running' : 'error',
              phaseLabel: (activeStep && activeStep.title) || ogaJob.phaseLabel || ogaJob.step || ogaJob.message || '正在部署 AMD OGA 环境…',
              percent: typeof ogaJob.percent === 'number' ? ogaJob.percent : null,
              got: Number(ogaJob.got) || 0,
              total: Number(ogaJob.total) || 0,
              speed: Number(ogaJob.speed) || 0,
              line: lastTail || ogaJob.line || ogaJob.log || '',
              error: ogaJob.error || (ogaFailed ? '部署失败，请检查诊断日志' : ''),
            }
          })() : null,
          variants: ogaReady ? [{ key: 'amd-hybrid', label: 'AMD OGA 环境', route: 'oga/remove', body: {} }] : [],
          actionLabel: ogaRunning ? '安装中…' : (ogaReady ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || ogaRunning,
          onAction: () => post('oga/setup/start', {}, '部署 AMD OGA 环境', () => refresh(true)),
        },
        {
          id: 'tts', category: 'tts', badge: 'TTS', name: 'ONNX TTS', desc: '内置语音合成与原声克隆引擎（DirectML · 已检测 ' + ttsModelCount + ' 个模型包）',
          installed: ttsReady,
          job: ttsInst && ttsInst.state !== 'idle' ? { state: ttsInst.state, phaseLabel: ttsInst.phaseLabel || ttsInst.line || '正在安装 ONNX TTS…', percent: ttsInst.percent != null ? ttsInst.percent : null, got: 0, total: 0, speed: 0, error: ttsInst.error || ttsInst.line || '' } : null,
          variants: ttsReady ? [{ key: 'tts', label: 'DirectML · ONNX', route: 'tts/remove', body: {} }] : [],
          actionLabel: ttsRunning ? '安装中…' : (ttsReady ? '重新安装' : '安装'),
          actionDisabled: busy || conflict || ttsRunning,
          onAction: () => post('tts/install', {}, '安装 ONNX TTS 运行时', () => refresh(true)),
        },
      ]

      const hubData = (ctx.s && ctx.s.hub) || {}
      const hubFrameworksMap = hubData.frameworks || {}
      const hubJobsMap = hubData.jobs || {}
      const hubLatestMap = hubData.latest || {}
      const hubItems = Object.values(hubFrameworksMap).filter(Boolean).map((fw) => {
        const job = hubJobsMap[fw.id] || null
        const isJobRunning = !!(job && job.state === 'running')
        const hasMulti = Array.isArray(fw.variants) && fw.variants.length > 1
        return {
          id: fw.id,
          category: fw.category || 'tools',
          badge: fw.badge || 'Hub',
          name: fw.name,
          desc: fw.desc,
          installed: !!fw.available,
          job,
          variants: (Array.isArray(fw.installedVariants) ? fw.installedVariants : []).map((v) => ({
            key: v.variant,
            label: v.label.replace(/^[^·]+·\s*/, '') + (v.version ? (' · ' + v.version) : ''),
            route: 'hub/remove',
            body: { id: fw.id, variant: v.variant },
          })),
          actionLabel: isJobRunning ? '安装中…' : (fw.available ? (hasMulti ? '安装其他版本' : '重新安装') : '安装'),
          actionDisabled: busy || conflict || isJobRunning,
          onAction: () => hasMulti
            ? openInstallPicker(fw.id)
            : post('hub/install', { id: fw.id, variant: fw.variants && fw.variants[0] ? fw.variants[0].id : '' }, '安装 ' + fw.name, () => refresh(true)),
        }
      })
      const allFamilyItems = familyItems.concat(hubItems)
      const runtimeCat = ctx.runtimeCategory || 'all'
      const setRuntimeCat = ctx.setRuntimeCategory || (() => {})
      const catTabs = [
        { id: 'all', label: '全部' },
        { id: 'llm', label: '大语言模型' },
        { id: 'media', label: '生图与生视频' },
        { id: 'tts', label: '语音合成 TTS' },
        { id: 'asr', label: '语音识别 ASR' },
        { id: 'tools', label: '媒体工具' },
      ]
      const filteredFamilyItems = runtimeCat === 'all'
        ? allFamilyItems
        : allFamilyItems.filter((x) => x.category === runtimeCat)

      const hubUpdateRows = Object.values(hubFrameworksMap)
        .filter((fw) => fw && (fw.available || (hubJobsMap[fw.id] && (hubJobsMap[fw.id].state === 'running' || hubJobsMap[fw.id].state === 'error'))))
        .map((fw) => {
          const job = hubJobsMap[fw.id] || null
          const lat = hubLatestMap[fw.id] || null
          const jobError = (job && job.state === 'error') ? (job.error || '操作失败') : ''
          const checkError = (lat && lat.error) || ''
          return {
            id: 'hub-' + fw.id,
            name: fw.name,
            testid: 'dnp-update-' + fw.id,
            btnTestId: 'dnp-runtime-update-' + fw.id,
            installed: !!fw.available,
            current: fw.available ? ((fw.variant || '') + (fw.version ? (' · ' + fw.version) : '')) : '',
            latest: (lat && lat.latest) || '',
            checked: !!(lat && lat.checked),
            available: !!(lat && lat.available),
            running: !!(job && job.state === 'running'),
            progress: normDlJob(job, '正在安装 ' + fw.name + '…'),
            jobError,
            error: jobError || (fw.available ? checkError : ''),
            onUpdate: () => post('hub/update', { id: fw.id, variant: fw.variant || (fw.variants && fw.variants[0] ? fw.variants[0].id : '') }, '更新 ' + fw.name, () => refresh(true)),
          }
        })

      const llamaJobErr = (llamaDlJob && llamaDlJob.state === 'error' ? (llamaDlJob.error || '操作失败') : '')
        || (llamaUpProg && llamaUpProg.state === 'error' ? (llamaUpProg.error || '操作失败') : '')
      const flmJobErr = (flmDlJob && flmDlJob.state === 'error' ? (flmDlJob.error || '操作失败') : '')
        || (flmUpProg && flmUpProg.state === 'error' ? (flmUpProg.error || '操作失败') : '')
      const strataHasInstalled = strataInstalled || !!(strataUp && strataUp.installed)
      const sdJobErr = (sdJob && sdJob.state === 'error') ? (sdJob.error || sdJob.reason || '操作失败') : ''
      const ttsJobErr = ttsInst.state === 'error' ? (ttsInst.error || ttsInst.line || '操作失败') : ''

      const updateRows = [
        {
          id: 'llamacpp', name: 'llama.cpp', testid: 'dnp-update-llamacpp', btnTestId: 'dnp-update-install-llamacpp',
          installed: llamaInstalled,
          current: llamaItem && llamaItem.current,
          latest: llamaItem && llamaItem.latest,
          checked: !!(llamaItem && llamaItem.latest),
          available: !!(llamaItem && llamaItem.available),
          running: llamaRunning,
          progress: normDlJob(llamaDlJob && llamaDlJob.state === 'running' ? llamaDlJob : llamaUpProg, '正在更新 llama.cpp…'),
          progressTestId: 'dnp-runtime-progress-llamacpp',
          jobError: llamaJobErr,
          error: llamaJobErr || (llamaInstalled ? ((llamaItem && llamaItem.error) || '') : ''),
          onUpdate: () => post('update', { id: 'llamacpp' }, '更新 llama.cpp', () => refresh()),
        },
        {
          id: 'strata', name: 'Strata', testid: 'dnp-update-strata', btnTestId: 'dnp-runtime-update-strata',
          installed: strataHasInstalled,
          current: (strataUp && strataUp.engineOutdated)
            ? ((strataUp.current || (backends && backends.strata && backends.strata.version) || '') + '（引擎 ' + strataUp.engineVersion + ' 待升级到 ' + strataUp.controlBuild + '）')
            : ((strataUp && strataUp.current) || (backends && backends.strata && backends.strata.version) || ''),
          latest: (strataUp && strataUp.latest) || '',
          engineOutdated: !!(strataUp && strataUp.engineOutdated),
          engineVersion: (strataUp && strataUp.engineVersion) || '',
          controlBuild: (strataUp && strataUp.controlBuild) || '',
          updateLabel: (strataUp && strataUp.engineOutdated && strataUp.controlBuild)
            ? ('更新引擎到 ' + strataUp.controlBuild)
            : '',
          checked: !!(strataUp && strataUp.checked),
          available: !!(strataUp && strataUp.available),
          running: su.running,
          progress: su.running ? {
            phaseLabel: (strataUpdate && strataUpdate.phaseLabel) || su.label || '正在更新 Strata…',
            percent: su.percent,
            got: Number(strataUpdate && strataUpdate.got) || 0,
            total: Number(strataUpdate && strataUpdate.total) || 0,
            speed: Number(strataUpdate && strataUpdate.speed) || 0,
            line: (strataUpdate && strataUpdate.line) || '',
          } : null,
          progressTestId: 'dnp-runtime-progress-strata',
          jobError: su.error || '',
          error: su.error || (strataHasInstalled ? ((strataUp && strataUp.error) || '') : ''),
          onUpdate: () => post('strata/update', {}, '更新 Strata', () => refresh()),
        },
        {
          id: 'sd-cpp', name: 'stable-diffusion.cpp', testid: 'dnp-update-sd', btnTestId: 'dnp-runtime-update-sd',
          installed: sdInstalled,
          current: sdInfo && sdInfo.available ? ((sdInfo.variant || 'manual') + (sdInfo.version ? (' · ' + sdInfo.version) : '')) : '',
          latest: (sdUp && sdUp.latest) || '',
          checked: !!(sdUp && sdUp.checked),
          available: !!(sdUp && sdUp.available),
          running: sdRunning,
          progress: normDlJob(sdJob, '正在更新 stable-diffusion.cpp…'),
          progressTestId: 'dnp-runtime-progress-sd',
          jobError: sdJobErr,
          error: sdJobErr || (sdInstalled ? ((sdUp && sdUp.error) || '') : ''),
          onUpdate: () => (sdInfo && sdInfo.source === 'managed')
            ? post('sd/update', { variant: sdInfo.variant }, '更新 stable-diffusion.cpp', () => refresh())
            : openInstallPicker('sd-cpp'),
        },
        {
          id: 'flm', name: 'FastFlowLM', testid: 'dnp-update-flm', btnTestId: 'dnp-update-install-flm',
          installed: flmInstalled,
          current: (flmItem && flmItem.current) || '',
          latest: (flmItem && flmItem.latest) || '',
          checked: !!(flmItem && flmItem.latest),
          available: !!(flmItem && flmItem.available),
          running: flmRunning,
          progress: normDlJob(flmDlJob && flmDlJob.state === 'running' ? flmDlJob : flmUpProg, '正在更新 FastFlowLM…'),
          progressTestId: 'dnp-runtime-progress-flm',
          jobError: flmJobErr,
          error: flmJobErr || (flmInstalled ? ((flmItem && flmItem.error) || '') : ''),
          onUpdate: () => post('update', { id: 'flm' }, '更新 FastFlowLM', () => refresh()),
        },
        {
          id: 'tts', name: 'ONNX TTS', testid: 'dnp-update-tts', btnTestId: 'dnp-runtime-install-tts',
          installed: ttsReady,
          current: (ttsUp && ttsUp.current) || (ctx.tts && ctx.tts.runtime && ctx.tts.runtime.version) || (ttsReady ? 'DirectML · ONNX' : ''),
          latest: (ttsUp && ttsUp.latest) || '',
          checked: !!(ttsUp && ttsUp.checked),
          available: !!(ttsUp && ttsUp.available),
          running: ttsRunning,
          progress: ttsRunning ? { phaseLabel: ttsInst.phaseLabel || ttsInst.line || '正在更新 ONNX TTS…', percent: ttsInst.percent != null ? ttsInst.percent : null, got: 0, total: 0, speed: 0, line: ttsInst.line || '' } : null,
          progressTestId: 'dnp-runtime-progress-tts',
          jobError: ttsJobErr,
          error: ttsJobErr || (ttsReady ? ((ttsUp && ttsUp.error) || '') : ''),
          onUpdate: () => post('tts/install', {}, '更新 ONNX TTS', () => refresh(true)),
        },
      ]

      const renderUpdateRow = (item) => {
        const hint = item.running
          ? ''
          : (item.error
            ? ('操作失败：' + item.error)
            : (item.installed
              ? ('当前 ' + (item.current || '已安装') + (item.latest ? (' · 最新 ' + item.latest) : ''))
              : '未安装 · 可在下方引擎卡片安装'))
        const actionNode = item.running
          ? h(Btn, { label: '更新中…', kind: 'secondary', small: true, disabled: true, 'data-testid': item.btnTestId })
          : (!item.installed
            ? h(Pill, { tone: 'neutral' }, '未安装')
            : (item.available
              ? h(Btn, { label: item.updateLabel || (item.latest ? ('更新到 ' + item.latest) : '安装更新'), kind: 'primary', small: true, icon: 'download', 'data-testid': item.btnTestId, disabled: busy || conflict, onClick: item.onUpdate })
              : (item.jobError
                ? h(Btn, { label: '重试更新', kind: 'primary', small: true, icon: 'refresh', 'data-testid': item.btnTestId, disabled: busy || conflict, onClick: item.onUpdate })
                : (item.checked
                  ? h(Pill, { tone: 'ok' }, '已是最新')
                  : h(Pill, { tone: item.error ? 'err' : 'neutral' }, item.error ? '检查失败' : '未检查')))))
        return h('div', { key: item.id, className: 'dnp-modal-line', 'data-testid': item.testid, style: { flexDirection: 'column', alignItems: 'stretch', gap: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, width: '100%' } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('strong', null, item.name),
              hint ? h('div', { className: 'hc-form-hint', style: item.error ? { color: 'var(--hc-err)' } : undefined }, hint) : null),
            h('div', { style: { flexShrink: 0 } }, actionNode)),
          item.running ? renderRuntimeProgress(item.progress, item.progressTestId) : null)
      }

      const visibleUpdateRows = updateRows.concat(hubUpdateRows).filter((item) => item && (item.installed || item.running || !!item.jobError))

      const activeModelDl = (ctx.s && ctx.s.download && !ctx.s.download.runtime)
        ? ctx.s.download
        : ((backends && backends.download && !backends.download.runtime) ? backends.download : null)
      const hubTypeFilters = [
        { id: 'all', label: '全部类型' },
        { id: 'gguf', label: 'GGUF' },
        { id: 'strata', label: 'Strata' },
        { id: 'onnx', label: 'ONNX' },
        { id: 'diffusion', label: '生图 / 生视频' },
        { id: 'audio', label: '语音 TTS / ASR' },
      ]
      const curHubFilter = ctx.hubFilter || 'all'
      const setHubFilter = ctx.setHubFilter || (() => {})
      return h('div', { className: 'hc-view', 'data-screen': 'models' },
        h('div', { className: 'hc-subtabs', role: 'group', 'aria-label': '模型与引擎视图' },
          h('button', { type: 'button', className: 'hc-subtab', 'aria-pressed': modelPane !== 'runtimes', 'data-testid': 'dnp-models-pane-library', onClick: () => setModelPane('library') },
            h(Icon, { name: 'search', size: 13 }), '模型库与下载'),
          h('button', { type: 'button', className: 'hc-subtab', 'aria-pressed': modelPane === 'runtimes', 'data-testid': 'dnp-models-pane-runtimes', onClick: () => setModelPane('runtimes') },
            h(Icon, { name: 'cpu', size: 13 }), '推理引擎与更新')),

        modelPane === 'runtimes'
          ? h(React.Fragment, null,
            // 统一运行时更新中心（只展示已安装或正在安装/失败的框架，卸载后不再残留）
            h('section', { className: 'hc-card', 'data-testid': 'dnp-updates-card' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' }, h(Icon, { name: 'refresh', size: 15 }), '运行时更新中心'),
                h('div', { className: 'hc-card-side' },
                  h(Btn, { label: '检查更新', kind: 'secondary', small: true, icon: 'refresh', disabled: busy || conflict, onClick: () => post('updates/check', {}, '检查更新', () => refresh()) }))),
              h('div', { className: 'hc-card-body' },
                visibleUpdateRows.length
                  ? visibleUpdateRows.map(renderUpdateRow)
                  : h('div', { className: 'hc-form-hint' }, '暂无已安装的推理引擎，可在下方引擎卡片按需安装，或在添加模型时自动安装。'))),
            // 模态分类筛选栏（LLM / 生图与生视频 / TTS / ASR / 媒体工具）
            h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '框架分类筛选', 'data-testid': 'dnp-runtime-categories' },
              catTabs.map((ct) => {
                const count = ct.id === 'all' ? allFamilyItems.length : allFamilyItems.filter((x) => x.category === ct.id).length
                const active = runtimeCat === ct.id
                return h('button', {
                  key: ct.id, type: 'button',
                  className: 'hc-quick-chip' + (active ? ' is-active' : ''),
                  'aria-pressed': active,
                  onClick: () => setRuntimeCat(ct.id),
                }, ct.label + ' (' + count + ')')
              })),
            // 统一 AI 模型运行框架卡片网格
            h('div', { className: 'hc-list-grid' },
              filteredFamilyItems.map((fam) => h('div', { key: fam.id, className: 'hc-item-card', 'data-testid': 'dnp-runtime-' + fam.id },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                  h('span', { className: 'hc-item-title' }, fam.name),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    fam.badge ? h(Pill, { tone: 'neutral' }, fam.badge) : null,
                    h(Pill, { tone: fam.installed ? 'ok' : 'neutral' }, fam.installed ? '已安装' : '未安装'))),
                h('div', { className: 'hc-item-sub' }, fam.desc),
                fam.job && fam.job.state === 'running'
                  ? renderRuntimeProgress(fam.job)
                  : (fam.job && fam.job.state === 'error'
                    ? h('div', { className: 'hc-form-hint', style: { marginTop: 6, color: 'var(--hc-err)' } }, '操作失败：' + (fam.job.error || '未知错误'))
                    : null),
                fam.variants.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
                    fam.variants.map((item) => {
                      const cKey = 'rm-rt:' + item.key
                      const isConfirm = confirming === cKey
                      return h('div', {
                        key: item.key,
                        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
                        'data-testid': 'dnp-runtime-variant-' + item.key,
                      },
                      h(Pill, { tone: 'neutral' }, item.label),
                      isConfirm
                        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                          h(Btn, {
                            label: '确认卸载', kind: 'danger', small: true,
                            'data-testid': 'dnp-runtime-remove-confirm-' + item.key,
                            disabled: busy || conflict,
                            onClick: () => { setConfirming(''); post(item.route, item.body, '卸载 ' + item.label, () => refresh(true)) },
                          }),
                          h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                        : h(Btn, {
                          label: '卸载', kind: 'ghost', small: true,
                          'data-testid': 'dnp-runtime-remove-' + item.key,
                          disabled: busy || conflict,
                          onClick: () => setConfirming(cKey),
                        }))
                    }))
                  : null,
                h('div', { className: 'hc-item-foot' },
                  h(Btn, {
                    label: fam.actionLabel,
                    kind: fam.installed ? 'secondary' : 'primary', small: true, icon: 'download',
                    'data-testid': fam.actionTestId || undefined,
                    disabled: fam.actionDisabled,
                    onClick: fam.onAction,
                  }),
                  h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('runtime/open-dir', { family: fam.id }, '打开 ' + fam.name + ' 目录') }),
                  h(Btn, { label: '设备设置', kind: 'ghost', small: true, onClick: () => { ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('devices') } }))))))
          : h(React.Fragment, null,
            // 实时下载进度条（如有正在运行的模型下载任务）
            activeModelDl && activeModelDl.state === 'error'
              ? (() => {
                const dl = activeModelDl
                const canRetry = !!(dl.repo || dl.filePath || dl.url || (Array.isArray(dl.files) && dl.files.length))
                const isResumable = !!dl.resumable
                const savedGot = Number(dl.got) || 0
                const savedTotal = Number(dl.total) || 0
                return h('section', { className: 'hc-card', 'data-testid': 'dnp-download-error' },
                  h('div', { className: 'hc-card-head' },
                    h('div', { className: 'hc-card-title', style: { color: 'var(--hc-err)' } }, h(Icon, { name: 'alert', size: 15 }), '模型下载中断：' + (dl.file || dl.repo || '')),
                    h('div', { className: 'hc-card-side' },
                      canRetry ? h(Btn, {
                        label: isResumable ? '继续下载' : '重试下载',
                        kind: 'primary', small: true, icon: 'play', 'data-testid': 'dnp-download-retry',
                        onClick: () => (ctx.resumeDownload ? ctx.resumeDownload(dl) : post('model/download', {
                          ...(dl.repo ? { repo: dl.repo } : {}),
                          ...(dl.url && !dl.repo ? { url: dl.url } : {}),
                          file: (Array.isArray(dl.files) && dl.files[0]) || dl.filePath || dl.file || '',
                          ...(Array.isArray(dl.files) && dl.files.length > 1 ? { files: dl.files } : {}),
                          async: true,
                        }, isResumable ? '继续下载' : '重试下载', () => refresh(true))),
                      }) : null,
                      isResumable ? h(Btn, {
                        label: '清除残留', kind: 'danger', small: true, 'data-testid': 'dnp-download-clear',
                        onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(false) : post('model/download/cancel', { pause: false }, '清除未完成文件', () => refresh(true))),
                      }) : null,
                      h(Btn, { label: '知道了', kind: 'ghost', small: true, onClick: () => refresh(true) }))),
                  h('div', { className: 'hc-card-body' },
                    h('div', { className: 'hc-form-hint', style: { color: 'var(--hc-err)' } }, dl.error || '模型下载失败'),
                    isResumable && savedGot > 0
                      ? h('div', { className: 'hc-form-hint', style: { marginTop: 4 } },
                        '已保留本地进度：' + hubSizeText(savedGot) + (savedTotal > 0 ? (' / ' + hubSizeText(savedTotal)) : '') + '，点击「继续下载」将从断点续传。')
                      : null))
              })()
              : null,
            activeModelDl && (activeModelDl.state === 'running' || activeModelDl.state === 'paused')
              ? (() => {
                const dl = activeModelDl
                const isPaused = dl.state === 'paused'
                const total = Number(dl.total) || 0
                const got = Number(dl.got) || 0
                const pct = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : null
                const fileCount = Array.isArray(dl.files) ? dl.files.length : 0
                const fileIdx = Number(dl.index) || 0
                const speed = Number(dl.speed) || 0
                const threads = Number(dl.threads) || 0
                const etaSec = (!isPaused && speed > 0 && total > got) ? Math.ceil((total - got) / speed) : 0
                const fmtEta = (sec) => {
                  if (sec >= 3600) return `剩余约 ${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`
                  if (sec >= 60) return `剩余约 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
                  return `剩余约 ${sec} 秒`
                }
                const speedText = !isPaused && speed > 0 ? (`${hubSizeText(speed)}/s`) : ''
                const capText = Number(dl.maxSpeedMBps) > 0 ? (`限速 ${dl.maxSpeedMBps} MB/s`) : ''
                const threadText = !isPaused && threads > 1 ? (`${threads} 线程`) : ''
                const etaText = etaSec > 0 ? fmtEta(etaSec) : ''
                const extras = [speedText, capText, threadText, etaText].filter(Boolean).join(' · ')
                const batchPrefix = fileCount > 1 ? (`第 ${Math.min(fileIdx + 1, fileCount)}/${fileCount} 个文件 · `) : ''
                return h('section', { className: 'hc-card', 'data-testid': 'dnp-download-progress' },
                  h('div', { className: 'hc-card-head' },
                    h('div', { className: 'hc-card-title' },
                      h(Icon, { name: 'download', size: 15 }),
                      (isPaused ? '已暂停：' : '正在下载：') + (dl.file || dl.repo || '模型文件')),
                    h('div', { className: 'hc-card-side' },
                      isPaused
                        ? h(Btn, {
                          label: '继续下载', kind: 'primary', small: true, icon: 'play', 'data-testid': 'dnp-download-resume',
                          onClick: () => (ctx.resumeDownload ? ctx.resumeDownload(dl) : post('model/download', {
                            repo: dl.repo || '',
                            file: (Array.isArray(dl.files) && dl.files[0]) || dl.filePath || dl.file || '',
                            ...(Array.isArray(dl.files) && dl.files.length > 1 ? { files: dl.files } : {}),
                            async: true,
                          }, '继续下载', () => refresh(true))),
                        })
                        : h(Btn, {
                          label: '暂停', kind: 'ghost', small: true, 'data-testid': 'dnp-download-pause',
                          onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(true) : post('model/download/cancel', { pause: true }, '暂停下载', () => refresh(true))),
                        }),
                      h(Btn, {
                        label: '取消', kind: 'danger', small: true, 'data-testid': 'dnp-download-cancel',
                        onClick: () => (ctx.cancelDownload ? ctx.cancelDownload(false) : post('model/download/cancel', { pause: false }, '取消下载', () => refresh(true))),
                      }))),
                  h('div', { className: 'hc-card-body' },
                    h('div', { className: 'hc-progress' + (!isPaused && pct == null ? ' is-indet' : '') },
                      h('i', { style: pct != null ? { width: pct + '%' } : (isPaused ? { width: '0%' } : undefined) })),
                    h('div', { className: 'hc-form-hint' },
                      batchPrefix
                      + hubSizeText(got)
                      + (total > 0 ? (' / ' + hubSizeText(total) + '（' + pct + '%）') : '（已下载）')
                      + (extras ? (' · ' + extras) : '')
                      + (isPaused ? ' · 已暂停，可随时继续' : ''))))
              })()
              : null,
            // 双镜像模型全格式搜索与下载
            (() => {
              const cfgMirror = String(ctx.hubMirror || (ctx.c && ctx.c.download && ctx.c.download.mirror) || 'hf-mirror').toLowerCase()
              const mirrorLabel = cfgMirror === 'modelscope' ? 'ModelScope（魔搭）' : 'hf-mirror'
              return h('section', { className: 'hc-card' },
              h('div', { className: 'hc-card-head' },
                h('div', { className: 'hc-card-title' }, h(Icon, { name: 'download', size: 15 }), '搜索并下载模型', h(Pill, { tone: cfgMirror === 'modelscope' ? 'warn' : 'info' }, mirrorLabel)),
                h('div', { className: 'hc-card-side' },
                  h(Btn, { label: '下载设置', kind: 'ghost', small: true, icon: 'sliders', 'data-testid': 'dnp-goto-download-settings', onClick: () => { ctx.goto('settings'); if (ctx.setSettingsPane) ctx.setSettingsPane('download') } }),
                  h(Btn, { label: '打开目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开模型目录') }),
                  h(Btn, { label: '整理目录', kind: 'ghost', small: true, icon: 'spark', disabled: busy || conflict, onClick: () => post('mods/tidy', {}, '整理模型目录', () => refresh()) }))),
              h('div', { className: 'hc-card-body' },
                h('div', { className: 'hc-search-bar' },
                  h(Icon, { name: 'search', size: 15 }),
                  h('input', {
                    value: hubQuery, placeholder: `搜索 ${mirrorLabel} 模型仓库，例如 Qwen4、DeepSeek、IndexTTS、Flux…`,
                    onChange: (e) => setHubQuery(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') searchHub(hubQuery, curHubFilter) },
                  }),
                  h(Btn, { label: hubSearching ? '搜索中…' : '搜索', kind: 'primary', small: true, disabled: hubSearching || !String(hubQuery || '').trim(), onClick: () => searchHub(hubQuery, curHubFilter) })),
                h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '模型类型筛选' },
                  hubTypeFilters.map((tf) => {
                    const active = curHubFilter === tf.id
                    return h('button', {
                      key: tf.id,
                      type: 'button',
                      'data-testid': 'dnp-hub-filter-' + tf.id,
                      className: 'hc-quick-chip' + (active ? ' is-active' : ''),
                      'aria-pressed': active,
                      onClick: () => {
                        setHubFilter(tf.id)
                        if (String(hubQuery || '').trim()) searchHub(hubQuery, tf.id)
                      },
                    }, tf.label)
                  })),
                !(hubResults && hubResults.length) && !String(hubQuery || '').trim()
                  ? h('div', { className: 'hc-chip-row', 'data-testid': 'dnp-hub-quick-searches', style: { marginTop: 6, alignItems: 'center' } },
                    h('span', { className: 'hc-form-hint', style: { margin: 0 } }, '热门：'),
                    ['Qwen4', 'Qwen3', 'DeepSeek', 'Gemma', 'IndexTTS', 'Flux'].map((kw) =>
                      h('button', {
                        key: kw, type: 'button', className: 'hc-quick-chip',
                        onClick: () => { setHubQuery(kw); searchHub(kw, curHubFilter) },
                      }, kw)))
                  : null,
                (hubResults || []).length
                  ? h('div', { className: 'hc-list-grid' },
                    hubResults.map((r) => h('div', { key: r.id, className: 'hc-item-card' },
                      h('div', { className: 'hc-item-title' }, r.id),
                      h('div', { className: 'hc-item-sub' }, (r.downloads != null ? ('下载 ' + r.downloads) : '') + (r.likes != null ? (' · 点赞 ' + r.likes) : '')),
                      h('div', { className: 'hc-item-foot' },
                        h(Btn, { label: '选择文件下载', kind: 'primary', small: true, icon: 'download', onClick: () => openHubRepo(r.id) })))))
                  : null))
            })(),
            // 本地已下载模型网格
            h('section', { 'aria-label': '本地模型库' },
              h('div', { className: 'hc-sect-head', style: { marginBottom: 12 } },
                h('div', { className: 'hc-sect-title-row' },
                  h('h3', { className: 'hc-sect-title' }, '本地模型库'),
                  h(Pill, { tone: 'neutral' }, allModels.length + ' 个模型'),
                  h(Pill, { tone: 'info' }, '① 下载 → ② 添加设关键值 → ③ 自动装框启动'))),
              (ctx.s && ctx.s.autopilot && ctx.s.autopilot.running)
                ? h('div', { className: 'hc-card', style: { marginBottom: 12 }, 'data-testid': 'dnp-autopilot-progress' },
                  h('div', { className: 'hc-card-body' },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12.5 } },
                      h('strong', null, ctx.s.autopilot.phaseLabel || '正在后台准备模型…'),
                      h('span', { className: 'hc-mono' }, (ctx.s.autopilot.percent != null ? ctx.s.autopilot.percent + '%' : '进行中'))),
                    h('div', { className: 'hc-progress' },
                      h('i', { style: { width: (Number(ctx.s.autopilot.percent) || 15) + '%' } }))))
                : null,
              allModels.length
                ? (() => {
                  const cfgObj = (ctx.s && ctx.s.config) || {}
                  const normMount = (v) => String(v || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                  const mountedSet = new Set()
                  const addMounted = (v) => {
                    const n = normMount(v)
                    if (!n) return
                    mountedSet.add(n)
                    const lf = n.split('/').pop()
                    if (lf) mountedSet.add(lf)
                    const st = modelLeaf(n).toLowerCase()
                    if (st) mountedSet.add(st)
                  }
                  ;(Array.isArray(cfgObj.slots) ? cfgObj.slots : []).forEach((sl) => {
                    if (sl && sl.enabled !== false && sl.model) addMounted(sl.model)
                  })
                  if (cfgObj.tts && cfgObj.tts.enabled !== false && cfgObj.tts.model) {
                    addMounted(cfgObj.tts.model)
                  }
                  if (cfgObj.media && cfgObj.media.image && cfgObj.media.image.model) {
                    addMounted(cfgObj.media.image.model)
                  }
                  if (cfgObj.media && cfgObj.media.video && cfgObj.media.video.model) {
                    addMounted(cfgObj.media.video.model)
                  }
                  const lmQ = String(ctx.localModelQuery || '').trim().toLowerCase()
                  const lmF = ctx.localModelFilter || 'all'
                  const filteredModels = allModels.filter((m) => {
                    const bk = String(m.backend || '')
                    if (lmF === 'gguf' && !(bk.startsWith('llamacpp') || bk === 'gguf')) return false
                    if (lmF === 'strata' && !(isStrataFramework(bk) || bk === 'strata')) return false
                    if (lmF === 'npu' && !(bk === 'flm' || bk === 'amd-hybrid')) return false
                    if (lmF === 'media' && !(bk === 'onnx-tts' || bk === 'sd-image' || bk === 'sd-video')) return false
                    if (!lmQ) return true
                    const hay = [m.name, modelKey(m), m.id, m.file, bk].filter(Boolean).join(' ').toLowerCase()
                    return hay.includes(lmQ)
                  })
                  const localCats = [
                    { id: 'all', label: '全部' },
                    { id: 'gguf', label: 'GGUF' },
                    { id: 'strata', label: 'Strata' },
                    { id: 'npu', label: 'FLM/OGA' },
                    { id: 'media', label: '语音/媒体' },
                  ]
                  return h(React.Fragment, null,
                    h('div', { 'data-testid': 'dnp-local-models-filter', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 } },
                      h('input', {
                        type: 'text', className: 'hc-input', style: { maxWidth: 260 },
                        value: ctx.localModelQuery || '',
                        placeholder: '筛选本地模型名或路径…',
                        onChange: (e) => ctx.setLocalModelQuery(e.target.value),
                      }),
                      h('div', { className: 'hc-chip-row', role: 'group', 'aria-label': '本地模型分类筛选' },
                        localCats.map((cat) => h('button', {
                          key: cat.id, type: 'button',
                          className: 'hc-quick-chip' + (lmF === cat.id ? ' is-active' : ''),
                          'aria-pressed': lmF === cat.id,
                          onClick: () => ctx.setLocalModelFilter(cat.id),
                        }, cat.label)))),
                    filteredModels.length
                      ? h('div', { className: 'hc-list-grid' },
                        filteredModels.map((m) => {
                          const key = modelKey(m)
                          const label = m.name || modelLeaf(m.file || m.id || key)
                          const isMounted = [key, m.path, m.file, m.id].some((cand) => {
                            const n = normMount(cand)
                            if (!n) return false
                            const lf = n.split('/').pop()
                            const st = modelLeaf(n).toLowerCase()
                            return mountedSet.has(n) || (lf && mountedSet.has(lf)) || (st && mountedSet.has(st))
                          })
                          const noDelete = m.backend === 'sd-image' || m.backend === 'sd-video' || m.backend === 'amd-hybrid'
                          return h('div', { key: key + ':' + m.backend, className: 'hc-item-card' },
                            h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 } },
                              h('span', { className: 'hc-item-title' }, label),
                              h('span', { style: { display: 'inline-flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end', flexShrink: 0 } },
                                h(Tag, { tone: 'neutral' }, backendTitle(m.backend)),
                                isMounted ? h(Pill, { tone: 'ok', 'data-testid': 'dnp-model-mounted' }, '已挂载') : null)),
                            h('div', { className: 'hc-item-sub' }, sizeText(m.size) || (Number(m.sizeMB) > 0 ? hubSizeText(Number(m.sizeMB) * 1048576) : '') || m.file || m.id || ''),
                            h('div', { className: 'hc-item-foot' },
                              h(Btn, {
                                label: '加入工作台', kind: 'secondary', small: true, icon: 'plus',
                                disabled: busy || conflict,
                                onClick: () => {
                                  const isTtsModel = m.backend === 'onnx-tts'
                                  const isImgModel = m.backend === 'sd-image'
                                  const isVidModel = m.backend === 'sd-video'
                                  const vm = Array.isArray(ctx.visibleModes) ? ctx.visibleModes : []
                                  const firstStrata = vm.find((fm) => isStrataFramework(fm.id))
                                  const firstLlama = vm.find((fm) => String(fm.id || '').startsWith('llamacpp'))
                                  const initBackend = isTtsModel
                                    ? 'onnx-tts'
                                    : (isImgModel || isVidModel)
                                      ? 'sd-cpp'
                                      : (isStrataFramework(m.backend)
                                        ? (isStrataFramework(currentBackend) ? currentBackend : ((firstStrata && firstStrata.id) || 'strata-cuda'))
                                        : (m.backend === 'flm' || m.backend === 'amd-hybrid') ? m.backend
                                          : (String(currentBackend || '').startsWith('llamacpp') ? currentBackend : ((firstLlama && firstLlama.id) || 'llamacpp-vulkan')))
                                  setModals((md) => ({
                                    ...md,
                                    addSlot: {
                                      role: isTtsModel ? 'tts' : (isImgModel ? 'image' : (isVidModel ? 'video' : 'chat')),
                                      backend: initBackend,
                                      model: key, modelLabel: label, modelBackend: m.backend,
                                      lockedModel: true, device: '',
                                      contextWindow: '', steps: '', size: '1024x1024', speed: '1',
                                    },
                                  }))
                                },
                              }),
                              noDelete
                                ? null
                                : (confirming === 'del:' + key
                                  ? h(React.Fragment, null,
                                    h(Btn, { label: '确认删除', kind: 'danger', small: true, disabled: busy, onClick: () => { setConfirming(''); post('model/delete', { model: key, backend: m.backend }, '删除模型', () => { refresh(true); ctx.refreshMultiSlots() }) } }),
                                    h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                                  : h(Btn, { icon: 'trash', iconOnly: true, kind: 'ghost', small: true, title: '移至回收站', disabled: busy || conflict, onClick: () => setConfirming('del:' + key) }))))
                        }))
                      : h('div', { className: 'hc-empty' },
                        h('div', null, '没有匹配的本地模型。'),
                        h(Btn, { label: '清空筛选', kind: 'ghost', small: true, onClick: () => { ctx.setLocalModelQuery(''); ctx.setLocalModelFilter('all') } })))
                })()
                : h('div', { className: 'hc-empty' }, '本地 Mods 目录还没有发现模型，可以在上方搜索下载。'))))
    }

    function renderSettingsView(ctx) {
      const {
        settingsPane, setSettingsPane, settings, editSetting, settingsDirty,
        saveSettings, resetSettings, busy, conflict, c, backends, bootStatus, setBootDlg, health, post,
      } = ctx

      const panes = [
        { id: 'connect', label: '服务与网络', icon: 'network' },
        { id: 'devices', label: '显卡与设备', icon: 'cpu' },
        { id: 'performance', label: '显存与调度', icon: 'sliders' },
        { id: 'media', label: '媒体与语音', icon: 'wand' },
        { id: 'download', label: '下载与镜像', icon: 'download' },
        { id: 'runtime', label: '路径与环境', icon: 'folder' },
      ]

      const sectionHead = (title, desc) => h('div', { style: { paddingTop: 6, paddingBottom: 2, borderBottom: '1px solid var(--hc-line, rgba(128,128,128,.16))' } },
        h('div', { style: { fontSize: 13, fontWeight: 700, color: 'var(--hc-ink)' } }, title),
        desc ? h('div', { className: 'hc-form-hint', style: { marginTop: 2 } }, desc) : null)

      const physGpusAll = extractPhysGpus(health, backends)
      const isBackendInstalledAll = (bk) => {
        if (bk === 'strata') {
          if (backends && backends.strata && backends.strata.available === false) return false
          if (backends && backends.strata && backends.strata.available) return true
          return ((backends && backends.list) || []).some((b) => b && (b.id === 'strata' || /^strata-/.test(String(b.id || ''))) && b.installed) || physGpusAll.length > 0
        }
        return ((backends && backends.list) || []).some((b) => b && b.id === bk && b.installed)
      }
      const advHwOn = settings.advancedHardwareMode === true

      return h('div', { className: 'hc-view', 'data-screen': 'settings' },
        h('div', { className: 'hc-settings-layout' },
          h('nav', { className: 'hc-settings-nav', role: 'group', 'aria-label': '设置分组' },
            panes.map((p) => h('button', {
              key: p.id, type: 'button', className: 'hc-snav-btn',
              'aria-pressed': settingsPane === p.id,
              'data-testid': 'dnp-settings-pane-' + p.id,
              onClick: () => setSettingsPane(p.id),
            }, h(Icon, { name: p.icon, size: 15 }), p.label))),

          h('section', { className: 'hc-card' },
            h('div', { className: 'hc-card-head' },
              h('div', { className: 'hc-card-title' }, (panes.find((p) => p.id === settingsPane) || panes[0]).label),
              h('div', { className: 'hc-card-side' }, '保存后立即生效')),
            h('div', { className: 'hc-card-body' },
              settingsPane === 'connect' ? h('div', { className: 'hc-form-rows' },
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '显示名称'), h('div', { className: 'hc-form-hint' }, '显示在面板左上角和侧边栏')),
                  h('input', { id: 'dnp-display-name', className: 'hc-input', value: settings.displayName || '', disabled: busy, onChange: (e) => editSetting('displayName', e.target.value) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '服务端口'), h('div', { className: 'hc-form-hint' }, '0 表示自动分配；固定端口范围 1–65535')),
                  h('input', { id: 'dnp-port', className: 'hc-input is-mono', value: settings.frontPort, disabled: busy, onChange: (e) => editSetting('frontPort', e.target.value) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '允许局域网访问'), h('div', { className: 'hc-form-hint' }, '开启后同网段设备可访问推理端口')),
                  h(Switch, { id: 'dnp-lan', checked: !!settings.lanAccess, disabled: busy, onChange: (v) => editSetting('lanAccess', v) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '局域网免 Token（仅推理）'), h('div', { className: 'hc-form-hint' }, '仅对 /v1/* 推理请求免 Token，控制面仍受保护')),
                  h(Switch, { id: 'dnp-lan-noauth', checked: !!settings.lanNoAuth, disabled: busy, onChange: (v) => editSetting('lanNoAuth', v) })),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, 'API Token'), h('div', { className: 'hc-form-hint' }, settings.clearToken ? '保存后将清除现有 Token' : (c.hasApiToken ? '已设置：留空保留原值' : '留空表示不启用 Token（≥16 字符）'))),
                  h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                    h('input', { id: 'dnp-token', type: 'password', className: 'hc-input is-mono', placeholder: settings.clearToken ? '已标记清除' : (c.hasApiToken ? '••••••••（留空保留）' : '未设置'), value: settings.apiToken || '', disabled: busy || !!settings.clearToken, onChange: (e) => { editSetting('clearToken', false); editSetting('apiToken', e.target.value) } }),
                    c.hasApiToken ? h(Btn, {
                      label: settings.clearToken ? '撤销清除' : '清除 Token',
                      kind: settings.clearToken ? 'ghost' : 'danger',
                      small: true,
                      disabled: busy,
                      'data-testid': 'dnp-token-clear',
                      onClick: () => {
                        const next = !settings.clearToken
                        editSetting('clearToken', next)
                        if (next) editSetting('apiToken', '')
                      },
                    }) : null)),
                h('div', { className: 'hc-form-row' },
                  h('div', null, h('div', { className: 'hc-form-label' }, '开机自启动'), h('div', { className: 'hc-form-hint' }, bootStatus && bootStatus.enabled ? '已开启：登录 Windows 后自动拉起' : '关闭：随 DSH 启停')),
                  h(Btn, {
                    label: bootStatus && bootStatus.enabled ? '关闭自启动' : '开启自启动',
                    kind: bootStatus && bootStatus.enabled ? 'danger' : 'secondary', small: true, icon: 'shield',
                    disabled: busy || conflict,
                    onClick: () => setBootDlg({ step: bootStatus && bootStatus.enabled ? 'disable' : 'arm' }),
                  }))) : null,

              settingsPane === 'devices' ? (() => {
                const physGpus = physGpusAll
                const npus = (backends && backends.hardware && Array.isArray(backends.hardware.npus))
                  ? backends.hardware.npus.filter((n) => n && n.name)
                  : []
                const cpuInfo = (backends && backends.hardware && backends.hardware.cpu) || null
                const totalRamGB = (ctx.s && ctx.s.scheduler && ctx.s.scheduler.budgets && Number(ctx.s.scheduler.budgets.totalRamMB) > 0)
                  ? Math.round(Number(ctx.s.scheduler.budgets.totalRamMB) / 1024)
                  : 0
                const flmInstalled = isBackendInstalledAll('flm')
                const ogaInf = (ctx.s && ctx.s.inference) || {}
                const ogaOpt = Array.isArray(ogaInf.options) ? ogaInf.options.find((o) => o && o.id === 'amd-hybrid') : null
                const ogaMeta = ogaInf.oga || null
                const ogaReady = !!(
                  (ogaOpt && (ogaOpt.installed || ogaOpt.available || ogaOpt.ready))
                  || (ogaMeta && (ogaMeta.installed || ogaMeta.available || ogaMeta.ready))
                  || (ctx.s && ctx.s.hybrid && ctx.s.hybrid.available)
                  || !!(backends && backends.list && backends.list.some((b) => b && b.id === 'amd-hybrid' && b.installed))
                )
                const visibleBindingBackends = DEVICE_BINDING_BACKENDS.filter((bk) => isBackendInstalledAll(bk))
                const bindTitles = {
                  'llamacpp-vulkan': 'GPU · Vulkan',
                  'llamacpp-rocm': 'GPU · ROCm',
                  'llamacpp-cuda': 'GPU · CUDA',
                  strata: 'GPU · Strata',
                }
                const curBase = String(settings.computeBase || '').trim().toLowerCase()
                const baseChoices = availableComputeBases(physGpus)
                const gpuCompats = physGpus.map((g) => evaluateGpuCompatibility(g, curBase, backends, physGpus))
                const allCompatible = !curBase || gpuCompats.every((x) => x.compatible)
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-compute-base-card' },
                    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                      h('div', { style: { fontSize: 13, fontWeight: 700, color: 'var(--hc-ink)' } }, '计算基底与主显卡（强锁定）'),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                        curBase
                          ? h(Pill, { tone: allCompatible ? 'ok' : 'warn', dot: true }, allCompatible
                            ? (physGpus.length >= 2 ? '多卡同基底就绪' : '基底已锁定：' + curBase.toUpperCase())
                            : '存在不兼容显卡')
                          : h(Pill, { tone: 'neutral' }, '未锁定'),
                        h(Btn, {
                          label: '打开向导', kind: 'ghost', small: true, icon: 'wand',
                          disabled: busy,
                          onClick: () => ctx.setModals && ctx.setModals((m) => ({ ...m, baseWizard: true })),
                        }))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '图形 / 计算 API 基底'),
                        h('div', { className: 'hc-form-hint' }, '锁定后所有自动下载与框架选择严格只用该基底，绝不跨基底误装；换显卡后可在此随时更改。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-compute-base-select',
                        value: curBase,
                        disabled: busy,
                        onChange: (e) => editSetting('computeBase', e.target.value),
                      },
                      h('option', { value: '' }, '未锁定（自动）'),
                      baseChoices.map((b) => h('option', { key: b, value: b }, computeBaseLabel(b))),
                      curBase && !baseChoices.includes(curBase)
                        ? h('option', { value: curBase }, computeBaseLabel(curBase) + '（当前保存值）')
                        : null)),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '首选主显卡'),
                        h('div', { className: 'hc-form-hint' }, '默认运行主模型的显卡；不兼容当前基底的显卡会自动标出警告。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-preferred-gpu-select',
                        value: settings.preferredGpu != null ? String(settings.preferredGpu) : '',
                        disabled: busy,
                        onChange: (e) => editSetting('preferredGpu', e.target.value),
                      },
                      (() => {
                        const compatGpus = physGpus.filter((g, i) => !curBase || !gpuCompats[i] || gpuCompats[i].compatible)
                        const dualVal = compatGpus.length >= 2 ? compatGpus.map((g, i) => String(g.index ?? i)).join(',') : ''
                        const curPref = settings.preferredGpu != null ? String(settings.preferredGpu).trim().toLowerCase() : ''
                        const inOptions = !curPref
                          || curPref === 'cpu'
                          || (dualVal && curPref === dualVal)
                          || compatGpus.some((g, i) => String(g.index ?? i) === curPref)
                        return h(React.Fragment, null,
                          h('option', { value: '' }, '自动'),
                          compatGpus.map((g, i) => h('option', { key: String(g.index ?? i), value: String(g.index ?? i) }, formatGpuOption(g, i))),
                          dualVal
                            ? h('option', { value: dualVal }, '双卡（' + compatGpus.map((g, i) => 'GPU' + String(g.index ?? i)).join(' + ') + '）')
                            : null,
                          h('option', { value: 'cpu' }, 'CPU（纯 CPU · 零显存占用）'),
                          !inOptions
                            ? h('option', { value: curPref }, (/^\d+(?:,\d+)+$/.test(curPref) ? ('双卡 ' + curPref) : ('GPU' + curPref)) + '（当前保存值）')
                            : null)
                      })()))),
                  (physGpus.length || npus.length || cpuInfo)
                    ? h('div', { className: 'hc-list-grid', 'data-testid': 'dnp-gpu-cards' },
                      physGpus.map((g, i) => {
                        const ecc = gpuEccTag(g)
                        const vram = g.vramGB ? (g.vramGB + ' GB') : (g.vramMB ? vramText(g.vramMB) : '')
                        const cm = gpuCompats[i] || { compatible: true, tone: 'ok', badge: '', reason: '' }
                        return h('div', {
                          key: String(g.index ?? i) + ':' + (g.name || ''),
                          className: 'hc-item-card',
                          'data-testid': 'dnp-gpu-card-' + (g.index ?? i),
                        },
                          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                            h('span', { className: 'hc-item-title' }, gpuDisplayLabel(g)),
                            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                              cm.badge ? h(Pill, { tone: cm.tone, title: cm.reason || undefined }, cm.badge) : null,
                              h(Pill, { tone: cm.compatible ? 'ok' : 'warn' }, 'GPU' + (g.index ?? i)))),
                          h('div', { className: 'hc-item-sub' }, [g.vendor ? String(g.vendor).toUpperCase() : '', vram ? ('显存 ' + vram) : '', ecc || ''].filter(Boolean).join(' · ')),
                          !cm.compatible && cm.reason
                            ? h('div', { className: 'hc-form-hint', style: { color: 'var(--hc-warn, #d97706)', marginTop: 4 } }, cm.reason)
                            : null)
                      }),
                      npus.map((n, i) => h('div', { key: 'npu-' + i + ':' + (n.name || ''), className: 'hc-item-card', 'data-testid': 'dnp-npu-card-' + i },
                        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                          h('span', { className: 'hc-item-title' }, n.name),
                          h(Pill, { tone: 'ok' }, 'NPU')),
                        h('div', { className: 'hc-item-sub' }, [n.vendor ? String(n.vendor).toUpperCase() : 'NPU', n.status || '就绪'].filter(Boolean).join(' · ')))),
                      cpuInfo
                        ? h('div', { key: 'cpu-card', className: 'hc-item-card', 'data-testid': 'dnp-cpu-card' },
                          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                            h('span', { className: 'hc-item-title' }, cpuInfo.model || 'CPU'),
                            h(Pill, { tone: 'neutral' }, 'CPU')),
                          h('div', { className: 'hc-item-sub' }, [
                            (Number(cpuInfo.physicalCores || cpuInfo.physical) > 0) ? ((cpuInfo.physicalCores || cpuInfo.physical) + ' 核') : '',
                            (Number(cpuInfo.logicalCores || cpuInfo.logical) > 0) ? ((cpuInfo.logicalCores || cpuInfo.logical) + ' 线程') : '',
                            totalRamGB ? ('内存 ' + totalRamGB + ' GB') : '',
                          ].filter(Boolean).join(' · ')))
                        : null)
                    : h('div', { className: 'hc-empty' }, '尚未探测到可用计算设备'),
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-advanced-hw-card' },
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '高级功能（分框架绑卡 / 全量参数）'),
                        h('div', { className: 'hc-form-hint' }, '关闭时统一遵循上方全局「计算基底与首选主显卡」；开启后可按框架单独指定设备，并在添加模型时展开完整框架参数。')),
                      h(Switch, {
                        id: 'dnp-advanced-hw-toggle',
                        checked: advHwOn,
                        disabled: busy,
                        onChange: (v) => editSetting('advancedHardwareMode', v),
                      }))),
                  advHwOn ? h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-per-backend-devices' },
                    sectionHead('按框架单独指定设备', '覆盖全局首选主显卡；生图、生视频、TTS 的设备选择已统一收口至「媒体与语音」。'),
                    visibleBindingBackends.map((bk) => {
                      const isStrataBind = bk === 'strata'
                      const inv = inventoryForBackend(backends, bk)
                      let candidates = []
                      if (isStrataBind) {
                        candidates = physGpus.map((g, idx) => ({
                          value: String(g.index ?? idx),
                          label: formatGpuOption(g, idx),
                        }))
                      } else {
                        const devs = inv && Array.isArray(inv.devices) ? inv.devices : []
                        candidates = devs.map((raw) => {
                          const parsed = parseDeviceId(raw)
                          const hit = findPhysGpuForDevice(bk, raw, physGpus)
                          return {
                            value: parsed.id,
                            label: hit
                              ? formatGpuOption(hit.gpu, hit.index)
                              : (deviceShortName(raw) + '（' + parsed.id + '）'),
                          }
                        })
                        if (candidates.length >= 2) {
                          const allVal = candidates.map((x) => x.value).join(',')
                          candidates.push({ value: allVal, label: '双卡均衡（' + candidates.map((x) => x.label).join(' + ') + '）' })
                        }
                      }
                      const curVal = String((settings.deviceBinding && settings.deviceBinding[bk]) || '')
                      const hasCur = !curVal || candidates.some((x) => x.value === curVal)
                      const disabled = busy || !candidates.length
                      const hint = candidates.length
                        ? '选择该后端使用的显卡；「自动」交给驱动决定。'
                        : ((inv && inv.error) || '该后端未枚举到可用 GPU 设备')
                      return h('div', { key: bk, className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, bindTitles[bk] || bk),
                          h('div', { className: 'hc-form-hint' }, hint)),
                        h('select', {
                          className: 'hc-select',
                          'data-testid': 'dnp-device-bind-' + bk,
                          value: curVal,
                          disabled,
                          onChange: (e) => editSetting('deviceBinding', { ...(settings.deviceBinding || {}), [bk]: e.target.value }),
                        },
                        h('option', { value: '' }, '自动'),
                        candidates.map((cand) => h('option', { key: cand.value, value: cand.value }, cand.label)),
                        !hasCur ? h('option', { value: curVal }, curVal + '（当前保存值）') : null))
                    }),
                    (npus.length || flmInstalled)
                      ? h('div', { key: 'npu-flm', className: 'hc-form-row', 'data-testid': 'dnp-device-bind-flm' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, 'NPU · FastFlowLM'),
                          h('div', { className: 'hc-form-hint' }, npus.length ? ('运行于 ' + npus[0].name + '（专属 NPU，无需手动绑卡）。') : '已安装 FLM，等待探测到 AMD NPU。')),
                        h(Pill, { tone: flmInstalled && npus.length ? 'ok' : 'neutral' }, flmInstalled ? (npus.length ? 'NPU 就绪' : '已安装') : '未安装'))
                      : null,
                    (npus.length || ogaReady)
                      ? h('div', { key: 'npu-oga', className: 'hc-form-row', 'data-testid': 'dnp-device-bind-oga' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, 'NPU + iGPU · AMD OGA 混合'),
                          h('div', { className: 'hc-form-hint' }, 'NPU 负责预填充 + iGPU 负责解码（AI MAX 混合推理）。')),
                        h(Pill, { tone: ogaReady ? 'ok' : 'neutral' }, ogaReady ? '环境就绪' : '未配置'))
                      : null) : null)
              })() : null,

              settingsPane === 'performance' ? (() => {
                const ll = settings.lazyLoad || {}
                const setLl = (k, v) => editSetting('lazyLoad', { ...ll, [k]: v })
                const sched = settings.scheduler || { targetGpu: '', vramBudgetMB: '0', ramBudgetMB: '0', preemptPolicy: 'yield', evictSettleMs: '400', keepCpuServices: true }
                const setSched = (k, v) => editSetting('scheduler', { ...sched, [k]: v })
                const physGpusSched = physGpusAll.length
                  ? physGpusAll
                  : (((ctx.s && ctx.s.scheduler && Array.isArray(ctx.s.scheduler.gpus)) ? ctx.s.scheduler.gpus : []).map((g, i) => ({
                    index: g.index != null ? Number(g.index) : i,
                    name: String(g.name || ('GPU ' + i)),
                    vramMB: Number(g.vramTotalMB) || 0,
                  })))
                const chosenGpuObj = sched.targetGpu !== ''
                  ? physGpusSched.find((g, i) => String(g.index ?? i) === String(sched.targetGpu))
                  : null
                const maxDetectedVram = chosenGpuObj && chosenGpuObj.vramMB > 0
                  ? chosenGpuObj.vramMB
                  : Math.max(0, ...physGpusSched.map((g) => g.vramMB || 0))
                const vramMaxMB = maxDetectedVram > 0 ? Math.max(4096, Math.ceil(maxDetectedVram / 1024) * 1024) : 16384
                const curVramMB = Math.min(vramMaxMB, Math.max(0, Number(sched.vramBudgetMB) || 0))
                const totalRamMB = (ctx.s && ctx.s.scheduler && ctx.s.scheduler.budgets && Number(ctx.s.scheduler.budgets.totalRamMB) > 0)
                  ? Number(ctx.s.scheduler.budgets.totalRamMB)
                  : ((backends && backends.hardware && backends.hardware.ram && Number(backends.hardware.ram.totalMB) > 0)
                    ? Number(backends.hardware.ram.totalMB)
                    : 32768)
                const ramMaxMB = Math.max(8192, Math.ceil(totalRamMB / 1024) * 1024)
                const curRamMB = Math.min(ramMaxMB, Math.max(0, Number(sched.ramBudgetMB) || 0))
                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows' },
                    sectionHead('统一资源池预算', '定义热层 GPU 显存与温层 RAM 内存池上限及抢占策略。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '调度基准显卡'),
                        h('div', { className: 'hc-form-hint' }, '选择后自动按该显卡物理显存校准下方显存预算滑轨上限。')),
                      h('select', {
                        className: 'hc-select', value: sched.targetGpu || '', disabled: busy,
                        'data-testid': 'dnp-sched-target-gpu',
                        onChange: (e) => {
                          const nextGpu = e.target.value
                          const hit = nextGpu !== '' ? physGpusSched.find((g, i) => String(g.index ?? i) === String(nextGpu)) : null
                          const rawMax = hit && hit.vramMB > 0 ? hit.vramMB : Math.max(0, ...physGpusSched.map((g) => g.vramMB || 0))
                          const nextMax = rawMax > 0 ? Math.max(4096, Math.ceil(rawMax / 1024) * 1024) : 16384
                          const clamped = Number(sched.vramBudgetMB) > nextMax ? String(nextMax) : sched.vramBudgetMB
                          editSetting('scheduler', { ...sched, targetGpu: nextGpu, vramBudgetMB: clamped })
                        },
                      },
                      (() => {
                        const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                        const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                        const isCpu = prefVal === 'cpu'
                        const singleGpu = !isDual && !isCpu
                          ? (prefVal !== '' ? physGpusSched.find((g, i) => String(g.index ?? i) === prefVal) : physGpusSched[0])
                          : null
                        const list = isDual ? physGpusSched : (singleGpu ? [singleGpu] : [])
                        const curVal = sched.targetGpu || ''
                        return h(React.Fragment, null,
                          h('option', { value: '' }, isDual ? '自动（按最大显存卡校准）' : '自动（跟随主卡）'),
                          list.map((g, idx) => {
                            const gi = g.index ?? idx
                            return h('option', { key: 'sg-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                          }),
                          !isDual && curVal && !list.some((g, i) => String(g.index ?? i) === curVal)
                            ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                            : null)
                      })())),
                    h('div', { className: 'hc-form-row' },
                      h('div', { style: { flex: 1, minWidth: 0 } },
                        h('div', { className: 'hc-slider-head' },
                          h('span', { className: 'hc-form-label' }, '热层 · GPU 显存预算'),
                          h('span', { className: 'hc-slider-val' }, curVramMB === 0 ? '自动' : ((curVramMB / 1024).toFixed(1) + ' GB · ' + curVramMB + ' / ' + vramMaxMB + ' MB')),
                          curVramMB > 0 ? h('button', { type: 'button', className: 'hc-param-clear', onClick: () => setSched('vramBudgetMB', '0') }, '× 自动') : null),
                        h('input', {
                          type: 'range', className: 'hc-range', min: 0, max: vramMaxMB, step: 256,
                          value: curVramMB, disabled: busy,
                          'data-testid': 'dnp-sched-vram-slider',
                          onChange: (e) => setSched('vramBudgetMB', String(e.target.value)),
                        }),
                        h('div', { className: 'hc-form-hint' }, '已按 ' + (chosenGpuObj ? formatGpuOption(chosenGpuObj, chosenGpuObj.index) : '最大物理显卡') + ' 校准为完整容量 ' + (vramMaxMB / 1024).toFixed(0) + ' GB。建议预留 10%–15% 余量以防 OOM（0 = 自动）。'))),
                    h('div', { className: 'hc-form-row' },
                      h('div', { style: { flex: 1, minWidth: 0 } },
                        h('div', { className: 'hc-slider-head' },
                          h('span', { className: 'hc-form-label' }, '温层 · 内存池预算（RAM 溢出/降级）'),
                          h('span', { className: 'hc-slider-val' }, curRamMB === 0 ? '自动' : ((curRamMB / 1024).toFixed(1) + ' GB / ' + (ramMaxMB / 1024).toFixed(0) + ' GB')),
                          [0, 16384, 32768, 49152].filter((v) => v === 0 || v <= ramMaxMB).map((v) =>
                            h('button', {
                              key: 'ram-preset-' + v,
                              type: 'button',
                              className: 'hc-param-clear' + (curRamMB === v ? ' is-active' : ''),
                              disabled: busy,
                              onClick: () => setSched('ramBudgetMB', String(v)),
                            }, v === 0 ? '自动' : ((v / 1024) + 'G')))),
                        h('input', {
                          type: 'range', className: 'hc-range', min: 0, max: ramMaxMB, step: 512,
                          value: curRamMB, disabled: busy,
                          'data-testid': 'dnp-sched-ram-slider',
                          onChange: (e) => setSched('ramBudgetMB', String(e.target.value)),
                        }),
                        (() => {
                          const hotEst = curVramMB > 0 ? curVramMB : Math.max(2048, vramMaxMB - Math.max(1536, Math.round(vramMaxMB * 0.15)))
                          const warmEst = curRamMB > 0 ? curRamMB : Math.max(4096, totalRamMB - 8192)
                          return h('div', { className: 'hc-form-hint' },
                            '当前统一运行池 ≈ 热层 ' + (hotEst / 1024).toFixed(1) + ' GB + 温层 ' + (warmEst / 1024).toFixed(1) + ' GB = ' + ((hotEst + warmEst) / 1024).toFixed(1) + ' GB（本机总内存 ' + (ramMaxMB / 1024).toFixed(0) + ' GB，建议为系统保留 6–8 GB）。')
                        })())),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '外部插队策略'),
                        h('div', { className: 'hc-form-hint' }, '工作流批处理期间遇到外部独立调用时的让出方式。')),
                      h('select', { className: 'hc-select', value: sched.preemptPolicy || 'yield', disabled: busy, onChange: (e) => setSched('preemptPolicy', e.target.value) },
                        h('option', { value: 'yield' }, '安全点插队（推荐）'),
                        h('option', { value: 'queue' }, '严格排队'),
                        h('option', { value: 'preempt' }, '立即抢占')))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('按需加载与回收', '显存紧张时按 LRU 自动卸载空闲模型，并在模型加载前自动规划分层。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '按需加载与显存压力回收'), h('div', { className: 'hc-form-hint' }, '显存不足时按 LRU 自动卸载最久未用模型')),
                      h(Switch, { id: 'dnp-ll-enabled', checked: ll.enabled !== false, disabled: busy, onChange: (v) => setLl('enabled', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '显存余量阈值（MB）'), h('div', { className: 'hc-form-hint' }, 'GPU 剩余显存低于该值时回收空闲槽位；0 = 关闭')),
                      h('input', { type: 'number', min: 0, max: 32768, step: 256, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.minFreeVramMB ?? '1024', disabled: busy, onChange: (e) => setLl('minFreeVramMB', e.target.value) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '按加载耗时自适应空闲时长'), h('div', { className: 'hc-form-hint' }, '加载越慢的模型保留越久（上限 900 秒）')),
                      h(Switch, { id: 'dnp-ll-adaptive', checked: ll.adaptiveIdle !== false, disabled: busy, onChange: (v) => setLl('adaptiveIdle', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'MoE 专家自动分层'), h('div', { className: 'hc-form-hint' }, 'llama.cpp 显存不足时自动把部分专家放 CPU')),
                      h(Switch, { id: 'dnp-ll-moe', checked: ll.moeAuto !== false, disabled: busy, onChange: (v) => setLl('moeAuto', v) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, '显存告急允许回收常驻模型'), h('div', { className: 'hc-form-hint' }, '低于阈值一半时连常驻槽位也参与 LRU 回收')),
                      h(Switch, { id: 'dnp-ll-preempt', checked: !!ll.preemptKeepLoaded, disabled: busy, onChange: (v) => setLl('preemptKeepLoaded', v) }))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('Strata 显存控制', '仅对 Strata 后端生效的空闲卸载与加载门槛。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 空闲卸载（秒）'), h('div', { className: 'hc-form-hint' }, '闲置后只卸权重、服务保活；0 = 关闭')),
                      h('input', { type: 'number', min: 0, max: 86400, step: 30, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.strataIdleUnloadSec ?? '300', disabled: busy, onChange: (e) => setLl('strataIdleUnloadSec', e.target.value) })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 加载显存门槛（MB）'), h('div', { className: 'hc-form-hint' }, '剩余显存不足时拒绝加载以免挤爆其它模型；0 = 不检查')),
                      h('input', { type: 'number', min: 0, max: 32768, step: 256, className: 'hc-input is-mono', style: { maxWidth: 140 }, value: ll.strataMinFreeVramMB ?? '1024', disabled: busy, onChange: (e) => setLl('strataMinFreeVramMB', e.target.value) }))))
              })() : null,

              settingsPane === 'media' ? (() => {
                const med = settings.media || { ffmpegExe: '', projectsDir: '', image: { backend: 'auto', deviceId: '', exePath: '', model: '', endpoint: '' }, video: { backend: 'auto', deviceId: '', endpoint: '', model: '' } }
                const wfCfg = settings.workflow || { scriptSlot: '', qaSlot: '', burnSubtitles: false, bgmPath: '' }
                const setImg = (k, v) => editSetting('media', { ...med, image: { ...(med.image || {}), [k]: v } })
                const setVid = (k, v) => editSetting('media', { ...med, video: { ...(med.video || {}), [k]: v } })
                const setWf = (k, v) => editSetting('workflow', { ...wfCfg, [k]: v })
                const physGpusMedia = physGpusAll
                const imgBackend = (med.image && med.image.backend) || 'auto'
                const vidBackend = (med.video && med.video.backend) || 'auto'
                const mergedSlots = mergeSlots(ctx.slots, ctx.c && ctx.c.slots)
                const llmSlots = mergedSlots.filter((x) => x && x.embed !== true && x.enabled !== false)
                const visionSlots = llmSlots.filter((x) => x.role === 'vision' || !!x.mmproj)
                const scannedImgModels = (ctx.s && ctx.s.media && ctx.s.media.image && Array.isArray(ctx.s.media.image.models))
                  ? ctx.s.media.image.models
                  : []
                const scannedVidModels = (ctx.s && ctx.s.media && ctx.s.media.video && Array.isArray(ctx.s.media.video.models))
                  ? ctx.s.media.video.models
                  : []
                const sdRt = (ctx.s && ctx.s.sd) || { available: false }
                const ttsDraft = settings.tts || {}
                const ttsInfo = ctx.tts || {}
                const setTts = (k, v) => editSetting('tts', { ...ttsDraft, [k]: v })

                return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
                  h('div', { className: 'hc-form-rows', 'data-testid': 'dnp-tts-settings' },
                    sectionHead('语音合成与原声克隆（ONNX TTS · /v1/audio/speech）', '紧凑 ONNX/DirectML 运行时，零 Python 依赖；支持单/双卡分流。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '启用内置语音克隆引擎'),
                        h('div', { className: 'hc-form-hint' }, '供 Edge 扩展或 DSH 调用跨语种原声中配。')),
                      h(Switch, {
                        id: 'dnp-tts-enabled',
                        checked: !!ttsDraft.enabled,
                        disabled: busy,
                        onChange: (v) => setTts('enabled', v),
                      })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '执行后端'),
                        h('div', { className: 'hc-form-hint' }, 'DirectML 原生通吃 AMD 与 NVIDIA；纯 CPU 零显存占用。')),
                      h('select', {
                        className: 'hc-select', 'data-testid': 'dnp-tts-provider',
                        value: ttsDraft.provider || 'auto', disabled: busy,
                        onChange: (e) => setTts('provider', e.target.value),
                      },
                      h('option', { value: 'auto' }, '自动（推荐 DirectML）'),
                      h('option', { value: 'dml' }, 'DirectML（通用 GPU）'),
                      h('option', { value: 'cuda' }, 'CUDA（仅 NVIDIA）'),
                      h('option', { value: 'cpu' }, '纯 CPU'))),
                    (() => {
                      const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                      const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                      const isCpu = prefVal === 'cpu'
                      const singleGpu = !isDual && !isCpu
                        ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                        : null
                      const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                      const curVal = ttsDraft.deviceId || ''
                      return h('div', { className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, isDual ? '运行设备（双卡分流）' : '运行设备'),
                          h('div', { className: 'hc-form-hint' },
                            ttsInfo.resolvedDevice
                              ? ('当前生效：' + ttsInfo.resolvedDevice.label + '（' + ttsInfo.resolvedDevice.reason + '）')
                              : (isDual ? '双卡自动优先副卡，单卡遵循省显存策略自动避让。' : (isCpu ? '当前为纯 CPU 模式，零显存占用。' : '当前为单卡模式，仅列出首选主显卡与 CPU。')))),
                        h('select', {
                          className: 'hc-select', 'data-testid': 'dnp-tts-device',
                          value: curVal, disabled: busy,
                          onChange: (e) => setTts('deviceId', e.target.value),
                        },
                        h('option', { value: '' }, isDual ? '自动（双卡优先副卡，单卡避让主模型）' : '自动'),
                        h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                        list.map((g, idx) => {
                          const gi = g.index ?? idx
                          return h('option', { key: 'tts-gpu-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                        }),
                        !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                          ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                          : null))
                    })(),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '空闲自动卸载（秒）'),
                        h('div', { className: 'hc-form-hint' }, '无合成请求后自动退出释放显存；0 = 常驻。')),
                      h('input', {
                        type: 'number', min: 0, max: 86400, step: 30,
                        className: 'hc-input is-mono', style: { maxWidth: 140 },
                        value: ttsDraft.idleSec ?? '300', disabled: busy,
                        onChange: (e) => setTts('idleSec', e.target.value),
                      }))),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('生图引擎', '本地后端扫描 Mods 目录；仅选择外部端点时展开 API 配置。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '生图后端'),
                        h('div', { className: 'hc-form-hint' }, '选择生图使用的引擎来源。')),
                      h('select', { className: 'hc-select', value: imgBackend, disabled: busy, onChange: (e) => setImg('backend', e.target.value) },
                        h('option', { value: 'auto' }, '自动选择'),
                        h('option', { value: 'sd-cpp' }, '本地 stable-diffusion.cpp'),
                        h('option', { value: 'openai-compat' }, '外部 OpenAI 兼容端点'),
                        h('option', { value: 'svg-card' }, '内置图文卡片'))),
                    (imgBackend === 'sd-cpp' || imgBackend === 'auto')
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '生图运行设备'),
                            h('div', { className: 'hc-form-hint' }, '选择实际运行物理卡，可与主模型 / TTS 分卡并行。')),
                          h('select', { className: 'hc-select', value: (med.image && med.image.deviceId) || '', disabled: busy, onChange: (e) => setImg('deviceId', e.target.value) },
                            (() => {
                              const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                              const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                              const isCpu = prefVal === 'cpu'
                              const singleGpu = !isDual && !isCpu
                                ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                                : null
                              const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                              const curVal = (med.image && med.image.deviceId) || ''
                              return h(React.Fragment, null,
                                h('option', { value: '' }, '自动'),
                                list.map((g, idx) => {
                                  const gi = g.index ?? idx
                                  return h('option', { key: 'ig-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                                }),
                                h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                                !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                                  ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                                  : null)
                            })())),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '本地生图模型（扫描 Mods）'),
                            h('div', { className: 'hc-form-hint' }, scannedImgModels.length ? ('已在 Mods 目录发现 ' + scannedImgModels.length + ' 个生图模型。') : '未在 Mods 目录发现 .safetensors / .ckpt / 扩散 GGUF 模型。')),
                          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                            h('select', { className: 'hc-select', value: (med.image && med.image.model) || '', disabled: busy || !scannedImgModels.length, onChange: (e) => setImg('model', e.target.value) },
                              h('option', { value: '' }, scannedImgModels.length ? '自动（第一个模型）' : 'Mods 中暂无生图模型'),
                              scannedImgModels.map((m) => h('option', { key: m.path, value: m.path }, m.relPath || m.name || m.id))),
                            h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开 Mods 目录') }))))
                      : null,
                    imgBackend === 'sd-cpp'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '托管运行时状态'),
                            h('div', { className: 'hc-form-hint' },
                              sdRt.available
                                ? ('已就绪：' + (sdRt.variant || 'manual') + (sdRt.version ? (' · ' + sdRt.version) : '') + '（可留空下方路径直接自动使用）')
                                : '尚未安装 stable-diffusion.cpp，可前往「模型 → 推理引擎与更新」一键安装。')),
                          h(Btn, {
                            label: sdRt.available ? '管理引擎' : '前往安装',
                            kind: sdRt.available ? 'secondary' : 'primary', small: true, icon: 'cpu',
                            onClick: () => { ctx.goto('models'); if (ctx.setModelPane) ctx.setModelPane('runtimes') },
                          })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '覆盖 sd-cli.exe 路径（可选）'),
                            h('div', { className: 'hc-form-hint' }, '留空自动使用托管安装的 stable-diffusion.cpp。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.exePath) || '', placeholder: '留空自动探测托管引擎', disabled: busy, onChange: (e) => setImg('exePath', e.target.value) })))
                      : null,
                    imgBackend === 'openai-compat'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图端点'),
                            h('div', { className: 'hc-form-hint' }, '例如 http://127.0.0.1:7860 或云端 OpenAI 兼容 API。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.endpoint) || '', placeholder: 'http://...', disabled: busy, onChange: (e) => setImg('endpoint', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图模型名'),
                            h('div', { className: 'hc-form-hint' }, '远程服务要求的 model 字段。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.image && med.image.model) || '', placeholder: '例如 flux-schnell / gpt-image-1', disabled: busy, onChange: (e) => setImg('model', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生图 API Key'),
                            h('div', { className: 'hc-form-hint' }, (med.image && med.image.hasApiKey) ? '已保存（留空保留原值）。' : '可选，远程服务需要鉴权时填写。')),
                          h('input', { type: 'password', className: 'hc-input is-mono', value: (med.image && med.image.apiKey) || '', placeholder: (med.image && med.image.hasApiKey) ? '•••• 已保存' : '可留空', disabled: busy, onChange: (e) => setImg('apiKey', e.target.value) })))
                      : null),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('生视频引擎', '支持本地 stable-diffusion.cpp（Wan/LTX）、内置 ffmpeg Ken Burns（纯 CPU 0 显存）或外部端点。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '生视频后端'),
                        h('div', { className: 'hc-form-hint' }, '选择生视频使用的引擎来源。')),
                      h('select', { className: 'hc-select', value: vidBackend, disabled: busy, onChange: (e) => setVid('backend', e.target.value) },
                        h('option', { value: 'auto' }, '自动选择'),
                        h('option', { value: 'sd-cpp' }, '本地 stable-diffusion.cpp'),
                        h('option', { value: 'ffmpeg-kenburns' }, '内置 ffmpeg Ken Burns'),
                        h('option', { value: 'openai-compat' }, '外部生视频端点'))),
                    (vidBackend === 'sd-cpp' || vidBackend === 'auto')
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '生视频运行设备'),
                            h('div', { className: 'hc-form-hint' }, '选择实际运行物理卡，可与主模型 / TTS 分卡调度。')),
                          h('select', { className: 'hc-select', value: (med.video && med.video.deviceId) || '', disabled: busy, onChange: (e) => setVid('deviceId', e.target.value) },
                            (() => {
                              const prefVal = String(settings.preferredGpu || '').trim().toLowerCase()
                              const isDual = /^\d+(?:,\d+)+$/.test(prefVal)
                              const isCpu = prefVal === 'cpu'
                              const singleGpu = !isDual && !isCpu
                                ? (prefVal !== '' ? physGpusMedia.find((g, i) => String(g.index ?? i) === prefVal) : physGpusMedia[0])
                                : null
                              const list = isDual ? physGpusMedia : (singleGpu ? [singleGpu] : [])
                              const curVal = (med.video && med.video.deviceId) || ''
                              return h(React.Fragment, null,
                                h('option', { value: '' }, '自动'),
                                list.map((g, idx) => {
                                  const gi = g.index ?? idx
                                  return h('option', { key: 'vg-' + gi, value: String(gi) }, formatGpuOption(g, idx))
                                }),
                                h('option', { value: 'cpu' }, 'CPU（零显存占用）'),
                                !isDual && curVal && curVal !== 'cpu' && !list.some((g, i) => String(g.index ?? i) === curVal)
                                  ? h('option', { value: curVal }, 'GPU' + curVal + '（当前保存值）')
                                  : null)
                            })())),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '本地生视频模型（扫描 Mods）'),
                            h('div', { className: 'hc-form-hint' }, scannedVidModels.length ? ('已在 Mods 目录发现 ' + scannedVidModels.length + ' 个生视频模型。') : '未在 Mods/Video 或 Mods 目录发现 Wan/LTX 等视频扩散模型。')),
                          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                            h('select', { className: 'hc-select', value: (med.video && med.video.model) || '', disabled: busy || !scannedVidModels.length, onChange: (e) => setVid('model', e.target.value) },
                              h('option', { value: '' }, scannedVidModels.length ? '自动（第一个视频模型）' : 'Mods 中暂无生视频模型'),
                              scannedVidModels.map((m) => h('option', { key: m.path, value: m.path }, m.relPath || m.name || m.id))),
                            h(Btn, { label: '目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('mods/open', {}, '打开 Mods 目录') }))))
                      : null,
                    vidBackend === 'sd-cpp'
                      ? h('div', { className: 'hc-form-row' },
                        h('div', null,
                          h('div', { className: 'hc-form-label' }, '托管运行时状态'),
                          h('div', { className: 'hc-form-hint' },
                            sdRt.available
                              ? ('已就绪：' + (sdRt.variant || 'manual') + (sdRt.version ? (' · ' + sdRt.version) : '') + '（自动复用同一 stable-diffusion.cpp 引擎）')
                              : '尚未安装 stable-diffusion.cpp，可前往「模型 → 推理引擎与更新」一键安装。')),
                        h(Btn, {
                          label: sdRt.available ? '管理引擎' : '前往安装',
                          kind: sdRt.available ? 'secondary' : 'primary', small: true, icon: 'cpu',
                          onClick: () => { ctx.goto('models'); if (ctx.setModelPane) ctx.setModelPane('runtimes') },
                        }))
                      : null,
                    vidBackend === 'openai-compat'
                      ? h(React.Fragment, null,
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频端点'),
                            h('div', { className: 'hc-form-hint' }, '例如局域网另一台机器或云端视频服务。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.video && med.video.endpoint) || '', placeholder: 'http://...', disabled: busy, onChange: (e) => setVid('endpoint', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频模型名'),
                            h('div', { className: 'hc-form-hint' }, '外部生视频端点使用的模型名。')),
                          h('input', { type: 'text', className: 'hc-input is-mono', value: (med.video && med.video.model) || '', placeholder: '例如 wan2.1 / ltx-video', disabled: busy, onChange: (e) => setVid('model', e.target.value) })),
                        h('div', { className: 'hc-form-row' },
                          h('div', null,
                            h('div', { className: 'hc-form-label' }, '外部生视频 API Key'),
                            h('div', { className: 'hc-form-hint' }, (med.video && med.video.hasApiKey) ? '已保存（留空保留原值）。' : '可选，远程服务需要鉴权时填写。')),
                          h('input', { type: 'password', className: 'hc-input is-mono', value: (med.video && med.video.apiKey) || '', placeholder: (med.video && med.video.hasApiKey) ? '•••• 已保存' : '可留空', disabled: busy, onChange: (e) => setVid('apiKey', e.target.value) })))
                      : null),

                  h('div', { className: 'hc-form-rows' },
                    sectionHead('视频工作流默认项', '自动脚本撰写、视觉质检、字幕烧录与背景音乐默认值。'),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认文稿模型'),
                        h('div', { className: 'hc-form-hint' }, '支持跨框架调用（如主 chat 用 Strata、辅助用 CUDA）。')),
                      h('select', { className: 'hc-select', value: wfCfg.scriptSlot || '', disabled: busy, onChange: (e) => setWf('scriptSlot', e.target.value) },
                        h('option', { value: '' }, '自动（主 chat）'),
                        llmSlots.map((sl) => h('option', { key: 'wf-s-' + sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' · ' + (sl.backend || ''))))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认视觉质检模型'),
                        h('div', { className: 'hc-form-hint' }, '开启 VLM 质检时调用此槽位审查出图质量。')),
                      h('select', { className: 'hc-select', value: wfCfg.qaSlot || '', disabled: busy, onChange: (e) => setWf('qaSlot', e.target.value) },
                        h('option', { value: '' }, visionSlots.length ? '自动（首个视觉模型）' : '无可用视觉模型'),
                        visionSlots.map((sl) => h('option', { key: 'wf-q-' + sl.id, value: sl.id }, (sl.alias || sl.role || sl.id) + ' · ' + (sl.backend || ''))))),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认硬烧字幕'),
                        h('div', { className: 'hc-form-hint' }, '将字幕直接烧录进 MP4 画面；关闭则封为软字幕轨。')),
                      h(Switch, { checked: !!wfCfg.burnSubtitles, disabled: busy, onChange: (v) => setWf('burnSubtitles', !!v), label: '默认硬烧字幕' })),
                    h('div', { className: 'hc-form-row' },
                      h('div', null,
                        h('div', { className: 'hc-form-label' }, '默认背景音乐（BGM）路径'),
                        h('div', { className: 'hc-form-hint' }, '本机音频文件绝对路径（如 mp3/wav），合成时自动循环混音。')),
                      h('input', { type: 'text', className: 'hc-input is-mono', value: wfCfg.bgmPath || '', placeholder: '留空不添加 BGM', disabled: busy, onChange: (e) => setWf('bgmPath', e.target.value) }))))
              })() : null,

              settingsPane === 'download' ? (() => {
                const dl = settings.download || {}
                const setDl = (k, v) => editSetting('download', { ...dl, [k]: v })
                const speedPresets = [
                  { label: '不限速', val: '0' },
                  { label: '2 MB/s', val: '2' },
                  { label: '5 MB/s', val: '5' },
                  { label: '10 MB/s', val: '10' },
                  { label: '20 MB/s', val: '20' },
                  { label: '50 MB/s', val: '50' },
                ]
                const curSpeedStr = String(dl.maxSpeedMBps == null ? '0' : dl.maxSpeedMBps)
                return h('div', { className: 'hc-form-rows' },
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '下载限速（MB/s）'),
                      h('div', { className: 'hc-form-hint' }, '0 表示不限速；多线程下载共享此总带宽上限，避免占满局域网带宽')),
                    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' } },
                      h('input', {
                        id: 'dnp-dl-speed', 'data-testid': 'dnp-dl-speed',
                        type: 'number', min: 0, max: 10000, step: 0.5,
                        className: 'hc-input is-mono',
                        value: curSpeedStr, disabled: busy,
                        onChange: (e) => setDl('maxSpeedMBps', e.target.value),
                      }),
                      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, justifyContent: 'flex-end' } },
                        speedPresets.map((p) => h('button', {
                          key: p.val, type: 'button',
                          className: 'hc-seg-btn' + (curSpeedStr === p.val ? ' is-active' : ''),
                          disabled: busy,
                          onClick: () => setDl('maxSpeedMBps', p.val),
                        }, p.label))))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '并发下载线程数'),
                      h('div', { className: 'hc-form-hint' }, '0 = 自动（CPU 核心数 50%，上限 6）；网络不稳定或容易被限流时建议调低至 1–4')),
                    h('select', {
                      id: 'dnp-dl-threads', 'data-testid': 'dnp-dl-threads',
                      className: 'hc-select',
                      value: String(dl.threads == null ? '0' : dl.threads), disabled: busy,
                      onChange: (e) => setDl('threads', e.target.value),
                    },
                    h('option', { value: '0' }, '自动（推荐，上限 6 线程）'),
                    h('option', { value: '1' }, '1 线程（单连接，最稳）'),
                    h('option', { value: '2' }, '2 线程'),
                    h('option', { value: '4' }, '4 线程'),
                    h('option', { value: '6' }, '6 线程'),
                    h('option', { value: '8' }, '8 线程'),
                    h('option', { value: '12' }, '12 线程'),
                    h('option', { value: '16' }, '16 线程'))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '模型下载镜像源'),
                      h('div', { className: 'hc-form-hint' }, '国内默认使用 hf-mirror；遇到单源限速或抽风时可切换魔搭 ModelScope')),
                    h('select', {
                      id: 'dnp-dl-mirror', 'data-testid': 'dnp-dl-mirror',
                      className: 'hc-select',
                      value: dl.mirror || 'hf-mirror', disabled: busy,
                      onChange: (e) => setDl('mirror', e.target.value),
                    },
                    h('option', { value: 'hf-mirror' }, 'hf-mirror（HuggingFace 镜像）'),
                    h('option', { value: 'modelscope' }, 'ModelScope（阿里魔搭）'))),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '失败自动重试次数'),
                      h('div', { className: 'hc-form-hint' }, '分片断流或仓库清单遇到 5xx/超时时的自动退避重试次数（0–10）')),
                    h('input', {
                      id: 'dnp-dl-retries', 'data-testid': 'dnp-dl-retries',
                      type: 'number', min: 0, max: 10, step: 1,
                      className: 'hc-input is-mono',
                      value: String(dl.retries == null ? '3' : dl.retries), disabled: busy,
                      onChange: (e) => setDl('retries', e.target.value),
                    })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '意外中断保留断点进度'),
                      h('div', { className: 'hc-form-hint' }, '开启后，断网或镜像 5xx 会保留 .part 临时文件供一键续传；校验失败仍会自动清理')),
                    h(Switch, {
                      id: 'dnp-dl-keep-partial',
                      checked: dl.keepPartialOnError !== false,
                      disabled: busy,
                      onChange: (v) => setDl('keepPartialOnError', v),
                    })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null,
                      h('div', { className: 'hc-form-label' }, '框架更新镜像前缀（可留空）'),
                      h('div', { className: 'hc-form-hint' }, '用于 llama.cpp / FLM / Strata / Hub 运行时更新：留空走默认国内镜像，填 off 直连 GitHub')),
                    h('input', {
                      id: 'dnp-dl-update-mirror', className: 'hc-input is-mono',
                      placeholder: '默认国内镜像',
                      value: settings.updateMirror || '', disabled: busy,
                      onChange: (e) => editSetting('updateMirror', e.target.value),
                    })))
              })() : null,

              settingsPane === 'runtime' ? (() => {
                const med = settings.media || {}
                return h('div', { className: 'hc-form-rows' },
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, '数据目录'), h('div', { className: 'hc-form-hint' }, '模型库与运行时根目录')),
                    h('input', { className: 'hc-input is-mono', value: settings.dataRoot || '', disabled: busy, onChange: (e) => editSetting('dataRoot', e.target.value) })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, 'Strata 可执行文件'), h('div', { className: 'hc-form-hint' }, '留空自动探测')),
                    h('input', { className: 'hc-input is-mono', value: settings.strataExe || '', disabled: busy, onChange: (e) => editSetting('strataExe', e.target.value) })),
                  h('div', { className: 'hc-form-row' },
                    h('div', null, h('div', { className: 'hc-form-label' }, 'ffmpeg 路径'), h('div', { className: 'hc-form-hint' }, '留空自动探测系统 PATH 或 WinGet 安装位置')),
                    h('input', { type: 'text', className: 'hc-input is-mono', value: med.ffmpegExe || '', placeholder: '自动探测', disabled: busy, onChange: (e) => editSetting('media', { ...med, ffmpegExe: e.target.value }) })))
              })() : null))),

        // 悬浮未保存更改 Dock
        settingsDirty
          ? h('div', { className: 'hc-save-dock', role: 'status' },
            h('span', { className: 'hc-save-dock-label' }, h(StatusDot, { tone: 'warn', live: true }), '有未保存的修改'),
            h(Btn, { label: '还原', kind: 'ghost', small: true, disabled: busy, onClick: resetSettings }),
            h(Btn, { label: '保存并生效', kind: 'primary', small: true, icon: 'check', disabled: busy || conflict, onClick: saveSettings }))
          : null)
    }

    function renderDiagView(ctx) {
      const { health, busy, conflict, post, absorb, loadDetails, diagnostics, logs, confirming, setConfirming, refresh, refreshMultiSlots, goto } = ctx
      return h('div', { className: 'hc-view', 'data-screen': 'diag' },
        h('div', { className: 'hc-diag-stats' },
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val', style: { color: 'var(--hc-ok)' } }, String(health.ok || 0)),
            h('span', { className: 'hc-stat-label' }, '正常项')),
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val', style: { color: health.bad.length ? 'var(--hc-warn)' : 'var(--hc-ink-3)' } }, String(health.bad.length)),
            h('span', { className: 'hc-stat-label' }, '需注意项')),
          h('div', { className: 'hc-stat-box' },
            h('span', { className: 'hc-stat-val' }, String(health.total || 0)),
            h('span', { className: 'hc-stat-label' }, '总检查项'))),

        h('section', { className: 'hc-card', 'data-testid': 'dnp-health-card' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'shield', size: 15 }), '健康自检'),
            h('div', { className: 'hc-card-side' },
              h(Btn, {
                label: '重新探测', kind: 'secondary', small: true, icon: 'refresh',
                'data-testid': 'dnp-health-refresh', disabled: busy || conflict,
                onClick: () => post('health/refresh', {}, '重新探测', (data) => {
                  if (data && Array.isArray(data.items)) absorb({ health: { items: data.items, generatedAt: data.generatedAt, ok: data.ok } }, true)
                }),
              }))),
          h('div', { className: 'hc-card-body' },
            health.bad.length
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                health.bad.map((it) => h(Banner, {
                  key: it.id, tone: healthTone(it.state), title: it.label || it.id,
                  actions: h(Btn, { label: '查看', kind: 'ghost', small: true, onClick: () => goto(it.go || 'settings') }),
                }, it.detail || '')))
              : h(Banner, { tone: 'ok', title: '全部自检通过' }, '所有环境检查项当前均处于正常状态。'),
            h('details', { className: 'hc-fold' },
              h('summary', null, '展开全部 ' + health.total + ' 项检查明细', h(Icon, { name: 'chevronDown', size: 14 })),
              h('div', { className: 'hc-fold-body' },
                health.items.map((it) => h('div', { key: it.id, className: 'dnp-modal-line' },
                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } }, h(StatusDot, { tone: healthTone(it.state) }), it.label || it.id),
                  h(Pill, { tone: healthTone(it.state) }, it.state || 'ok'))))))),

        h('section', { className: 'hc-card' },
          h('div', { className: 'hc-card-head' },
            h('div', { className: 'hc-card-title' }, h(Icon, { name: 'terminal', size: 15 }), '诊断信息与运行日志'),
            h('div', { className: 'hc-card-side' },
              h(Btn, { label: '读取诊断与日志', kind: 'secondary', small: true, 'data-testid': 'dnp-diag-btn', disabled: busy, onClick: loadDetails }),
              (diagnostics || logs)
                ? h(Btn, { label: '复制报告', kind: 'ghost', small: true, icon: 'copy', 'data-testid': 'dnp-diag-copy', disabled: busy, onClick: ctx.copyDiagReport })
                : null,
              h(Btn, { label: '打开日志目录', kind: 'ghost', small: true, icon: 'folder', disabled: busy, onClick: () => post('logs/open', {}, '打开日志') }),
              confirming === 'evict'
                ? h(React.Fragment, null,
                  h(Btn, { label: '确认回收全部', kind: 'danger', small: true, 'data-testid': 'dnp-evict-confirm', disabled: busy, onClick: () => { setConfirming(''); post('slot/evict', {}, '强制回收槽位', () => { refresh(); refreshMultiSlots() }) } }),
                  h(Btn, { label: '取消', kind: 'ghost', small: true, onClick: () => setConfirming('') }))
                : h(Btn, { label: '强制回收', kind: 'danger', small: true, 'data-testid': 'dnp-evict-btn', disabled: busy || conflict, onClick: () => setConfirming('evict') }))),
          h('div', { className: 'hc-card-body' },
            diagnostics ? h('pre', { className: 'hc-pre', 'data-testid': 'dnp-diag-pre' }, JSON.stringify(diagnostics, null, 2)) : null,
            diagnostics && diagnostics.bootLog && Array.isArray(diagnostics.bootLog.lines) && diagnostics.bootLog.lines.length
              ? h('details', { className: 'hc-fold', 'data-testid': 'dnp-diag-boot-log', style: { marginTop: 10 } },
                h('summary', null, '开机自启后台日志摘要（最后 ' + diagnostics.bootLog.lines.length + ' 行）', h(Icon, { name: 'chevronDown', size: 14 })),
                h('div', { className: 'hc-fold-body' },
                  h('pre', { className: 'hc-pre' }, diagnostics.bootLog.lines.join('\n'))))
              : null,
            logs
              ? (() => {
                const rawLines = Array.isArray(logs.lines)
                  ? logs.lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l))
                  : null
                if (!rawLines) return h('pre', { className: 'hc-pre', 'data-testid': 'dnp-logs-pre' }, JSON.stringify(logs, null, 2))
                const lq = String(ctx.logQuery || '').trim().toLowerCase()
                const onlyWE = !!ctx.logOnlyWarnErr
                const weRe = /\[(?:error|warn)\]|error|fail|exception|timeout|500|503|507/i
                const filtered = rawLines.filter((line) => {
                  if (onlyWE && !weRe.test(line)) return false
                  if (lq && !line.toLowerCase().includes(lq)) return false
                  return true
                })
                return h(React.Fragment, null,
                  h('div', { 'data-testid': 'dnp-logs-filter', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '10px 0 8px' } },
                    h('input', {
                      type: 'text', className: 'hc-input', style: { maxWidth: 280 },
                      value: ctx.logQuery || '',
                      placeholder: '按关键字过滤日志（如 error、strata、cuda）…',
                      onChange: (e) => ctx.setLogQuery(e.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'hc-quick-chip' + (onlyWE ? ' is-active' : ''),
                      'aria-pressed': onlyWE,
                      onClick: () => ctx.setLogOnlyWarnErr((v) => !v),
                    }, '仅错误/警告'),
                    h('span', { className: 'hc-form-hint', style: { margin: 0 } }, filtered.length + ' / ' + rawLines.length + ' 行')),
                  h('pre', { className: 'hc-pre', 'data-testid': 'dnp-logs-pre' }, filtered.join('\n') || '（无匹配日志行）'))
              })()
              : (!diagnostics ? h('div', { className: 'hc-empty' }, '点击右上「读取诊断与日志」查看运行快照与最近日志。') : null))))
    }

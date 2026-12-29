    /* -------------------------------------------------- UI primitives 4.0 --- */
    function Btn({ label, icon, kind, small, loading, iconOnly, className, children, ...props }) {
      const cls = ['hc-btn', kind ? 'is-' + kind : 'is-secondary', small ? 'is-sm' : '', iconOnly ? 'is-icon' : '', loading ? 'is-loading' : '', className || ''].filter(Boolean).join(' ')
      return h('button', { type: 'button', ...props, className: cls },
        loading ? h('span', { className: 'hc-spin', 'aria-hidden': 'true' }) : (icon ? h(Icon, { name: icon, size: small ? 13 : 14 }) : null),
        iconOnly ? null : (label != null ? h('span', null, label) : children))
    }

    function Pill({ tone, children, dot, className, ...props }) {
      const cls = ['hc-pill', tone ? 'is-' + tone : 'is-neutral', className || ''].filter(Boolean).join(' ')
      return h('span', { ...props, className: cls },
        dot ? h(StatusDot, { tone, live: tone === 'ok' }) : null,
        children)
    }

    function Tag({ tone, children, className, ...props }) {
      return h(Pill, { tone, className: 'hc-tag ' + (className || ''), ...props }, children)
    }

    function StatusDot({ tone, live }) {
      return h('span', {
        className: 'hc-dot' + (tone ? ' is-' + tone : '') + (live ? ' is-live' : ''),
        'aria-hidden': 'true',
      })
    }

    function Switch({ checked, onChange, disabled, id, label, testid }) {
      return h('label', { className: 'hc-switch' + (checked ? ' is-on' : '') + (disabled ? ' is-disabled' : ''), htmlFor: id, 'aria-label': label },
        h('input', {
          id, type: 'checkbox', checked: !!checked, disabled: !!disabled,
          'data-testid': testid,
          onChange: (e) => onChange && onChange(!!e.target.checked),
        }),
        h('span', { className: 'hc-switch-track', 'aria-hidden': 'true' },
          h('span', { className: 'hc-switch-thumb' })))
    }

    function StageRail({ stage }) {
      const steps = [
        { k: 'idle', label: '待命' },
        { k: 'starting-engine', label: '启动' },
        { k: 'loading-model', label: '加载' },
        { k: 'ready', label: '就绪' },
      ]
      const idx = stage === 'ready' ? 3 : stage === 'loading-model' ? 2 : (stage === 'pulling' || stage === 'starting-engine') ? 1 : 0
      return h('div', { className: 'hc-stage-rail', 'aria-label': '服务阶段：' + steps[idx].label },
        steps.map((st, i) => h('span', {
          key: st.k,
          className: 'hc-stage-seg' + (i < idx ? ' is-done' : i === idx && idx > 0 ? ' is-active' : ''),
          title: st.label,
        })))
    }

    function Banner({ tone, title, children, actions, testid }) {
      const role = tone === 'err' ? 'alert' : 'status'
      const icon = tone === 'err' ? 'alert' : tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info'
      return h('div', { className: 'hc-banner is-' + (tone || 'info'), role, 'data-testid': testid },
        h('span', { className: 'hc-banner-icon', 'aria-hidden': 'true' }, h(Icon, { name: icon, size: 15 })),
        h('div', { className: 'hc-banner-body' },
          title ? h('div', { className: 'hc-banner-title' }, title) : null,
          children ? h('div', { className: 'hc-banner-text' }, children) : null),
        actions ? h('div', { className: 'hc-banner-actions' }, actions) : null)
    }

    function Modal({ open, title, sub, icon, width, onClose, footer, testid, children }) {
      if (!open) return null
      return h('div', {
        className: 'hc-modal-mask',
        role: 'dialog',
        'aria-modal': 'true',
        'data-testid': testid,
        onClick: (e) => { if (e.target === e.currentTarget && onClose) onClose() },
      },
      h('div', { className: 'dnp-modal hc-modal', style: width ? { maxWidth: width } : undefined },
        h('div', { className: 'hc-modal-head' },
          h('div', { className: 'hc-modal-title-wrap' },
            icon ? h('span', { className: 'hc-modal-ico', 'aria-hidden': 'true' }, h(Icon, { name: icon, size: 16 })) : null,
            h('div', null,
              h('h3', { className: 'hc-modal-title' }, title),
              sub ? h('p', { className: 'hc-modal-sub' }, sub) : null)),
          onClose ? h('button', { type: 'button', className: 'hc-modal-x', 'aria-label': '关闭', onClick: onClose }, h(Icon, { name: 'close', size: 15 })) : null),
        h('div', { className: 'hc-modal-body' }, children),
        footer ? h('div', { className: 'dnp-modal-actions hc-modal-foot' }, footer) : null))
    }

    function Toast({ text, onClose }) {
      if (!text) return null
      return h('div', { className: 'hc-toast', role: 'status', 'aria-live': 'polite', 'data-testid': 'dnp-toast' },
        h('span', { className: 'hc-toast-ico', 'aria-hidden': 'true' }, h(Icon, { name: 'check', size: 14 })),
        h('div', { className: 'hc-toast-body' }, text),
        h('button', { type: 'button', className: 'hc-toast-x', 'aria-label': '关闭提示', 'data-testid': 'dnp-toast-close', onClick: onClose },
          h(Icon, { name: 'close', size: 13 })))
    }

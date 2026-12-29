    /* ------------------------------------------------------ icon system --- */
    const ICON_PATHS = {
      chip: ['M5.5 5.5h5v5h-5z', 'M5.5 2.5v2M10.5 2.5v2M5.5 11.5v2M10.5 11.5v2M2.5 5.5h2M2.5 10.5h2M11.5 5.5h2M11.5 10.5h2'],
      gauge: ['M2.6 11.2a5.9 5.9 0 1 1 10.8 0', 'M8 9.2l2.9-2.9', 'M7.4 9.8a.6.6 0 1 0 1.2 0'],
      layers: ['M8 2.2l5.6 2.9L8 8 2.4 5.1 8 2.2z', 'M2.4 8L8 10.9 13.6 8', 'M2.4 10.9L8 13.8l5.6-2.9'],
      sliders: ['M2.4 4.5h11.2', 'M2.4 8h11.2', 'M2.4 11.5h11.2', 'M5.5 3v3', 'M10.5 6.5v3', 'M6.8 10v3'],
      pulse: ['M1.8 8h2.6l1.5-4.4L9.2 12.2l1.6-4.2h3.4'],
      power: ['M8 2.4v5', 'M4.8 4.4a5.2 5.2 0 1 0 6.4 0'],
      play: ['M5.2 3.2L12.4 8l-7.2 4.8V3.2z'],
      stop: ['M4.4 4.4h7.2v7.2H4.4z'],
      refresh: ['M13.2 8a5.2 5.2 0 1 1-1.5-3.7', 'M13.4 2.6v3.5H9.9'],
      copy: ['M5.5 5.5h6.9a1.1 1.1 0 0 1 1.1 1.1v6.8a1.1 1.1 0 0 1-1.1 1.1H5.5a1.1 1.1 0 0 1-1.1-1.1V6.6a1.1 1.1 0 0 1 1.1-1.1z', 'M3.4 10.5h-.9a1 1 0 0 1-1-1V2.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.9'],
      check: ['M3 8.4l3.2 3.2L13 4.9'],
      plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
      pin: ['M9.8 2.2l4 4-1.4 1.4-1.2-.5-2.6 2.6.5 1.9-1.1 1.1L5.8 10.5 3.1 13.2l-.3-.3 2.7-2.7L3.3 8l1.1-1.1 1.9.5 2.6-2.6-.5-1.2 1.4-1.4z'],
      clock: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4z', 'M8 5v3.2l2.3 1.4'],
      edit: ['M10.8 2.6l2.6 2.6-7.8 7.8H3v-2.6l7.8-7.8z'],
      trash: ['M2.8 4.4h10.4', 'M6.2 4.4V2.8h3.6v1.6', 'M4.4 4.4l.7 8.8h5.8l.7-8.8'],
      search: ['M7.2 2.4a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6z', 'M10.8 10.8l2.8 2.8'],
      download: ['M8 2.4v7.2', 'M4.8 6.8L8 10l3.2-3.2', 'M2.8 13.2h10.4'],
      folder: ['M2.4 4.2h4l1.2 1.6h6v6.6H2.4z'],
      shield: ['M8 2l5 2.1v3.8c0 3.2-2.2 5.4-5 6.3-2.8-.9-5-3.1-5-6.3V4.1L8 2z', 'M6 8l1.5 1.5L10.3 6.6'],
      spark: ['M8 2.2l1.6 4.2 4.2 1.6-4.2 1.6L8 13.8l-1.6-4.2L2.2 8l4.2-1.6z'],
      alert: ['M8 2.4l6 10.2H2L8 2.4z', 'M8 6.5v3.1', 'M8 11.1v.1'],
      info: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4z', 'M8 7.2v3.6', 'M8 5.1v.1'],
      close: ['M4 4l8 8', 'M12 4l-8 8'],
      chevron: ['M6 3.8L10.2 8 6 12.2'],
      chevronDown: ['M3.8 6L8 10.2 12.2 6'],
      arrowRight: ['M3 8h10', 'M9 4l4 4-4 4'],
      arrowDown: ['M8 3v9.6', 'M4.6 9.4L8 12.8l3.4-3.4'],
      terminal: ['M2.8 4.4L6.4 8l-3.6 3.6', 'M7.6 11.6h5.6'],
      network: ['M2.8 11.5h10.4', 'M8 3v5.5', 'M5 8.5h6', 'M5 8.5v3', 'M11 8.5v3'],
      square: ['M3.2 3.2h9.6v9.6H3.2z'],
      cpu: ['M5 5h6v6H5z', 'M5.5 2v2M8 2v2M10.5 2v2M5.5 12v2M8 12v2M10.5 12v2M2 5.5h2M2 8h2M2 10.5h2M12 5.5h2M12 8h2M12 10.5h2'],
      zap: ['M8.8 2L3.5 9h4l-.3 5 5.3-7h-4l.3-5z'],
      film: ['M2.2 3.2h11.6v9.6H2.2z', 'M5.2 3.2v9.6M10.8 3.2v9.6M2.2 6.4h3M2.2 9.6h3M10.8 6.4h3M10.8 9.6h3'],
      image: ['M2.4 3.2h11.2v9.6H2.4z', 'M5.5 6.4a.9.9 0 1 0 0 .01', 'M3.2 11.2l3.1-3.1 2.2 2.2 2.2-2.2 2.1 3.1'],
      wand: ['M2.8 13.2l7.6-7.6', 'M9.6 2.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z', 'M12.6 8.2l.4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4z'],
    }

    function Icon({ name, size, className }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.spark
      const s = size || 15
      return h('svg', {
        width: s, height: s, viewBox: '0 0 16 16', fill: 'none',
        className: className || undefined, 'aria-hidden': 'true', focusable: 'false',
      }, paths.map((d, i) => h('path', {
        key: i, d, stroke: 'currentColor', strokeWidth: 1.45,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      })))
    }

    function ChipIcon() {
      return h('svg', { width: 20, height: 20, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 4, y: 4, width: 12, height: 12, rx: 3, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 7.2, y: 7.2, width: 5.6, height: 5.6, rx: 1.3, fill: 'currentColor', opacity: 0.25, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M7 1.5v2.2M13 1.5v2.2M7 16.3v2.2M13 16.3v2.2M1.5 7h2.2M1.5 13h2.2M16.3 7h2.2M16.3 13h2.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

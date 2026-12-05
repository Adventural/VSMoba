(function () {
  'use strict';

  const config = window.__VSMOBA__ || {};
  const vscode = acquireVsCodeApi();
  const grid = document.getElementById('grid');
  const panes = new Map();
  const pending = new Map();
  const blankLabel = config.blankLabel || 'Blank';

  let layout = normalizeLayout(config.layout);
  let descriptors = Array.isArray(config.panes) ? config.panes : [];

  const rootStyle = getComputedStyle(document.documentElement);
  const readColor = (name, fallback) => {
    const value = rootStyle.getPropertyValue(name).trim();
    return value || fallback;
  };

  const theme = {
    background: readColor('--vscode-editor-background', '#1e1e1e'),
    foreground: readColor('--vscode-editor-foreground', '#cccccc'),
    cursor: readColor('--vscode-editorCursor-foreground', '#ffffff'),
    selectionBackground: readColor('--vscode-editor-selectionBackground', 'rgba(255,255,255,0.25)'),
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#ffffff',
  };

  const terminalOptions = {
    cursorBlink: true,
    cursorStyle: 'bar',
    fontSize: 13,
    lineHeight: 1.15,
    fontFamily:
      readColor('--vscode-editor-font-family', '') ||
      'Menlo, Monaco, "SF Mono", "Cascadia Code", monospace',
    scrollback: 8000,
    macOptionIsMeta: true,
    theme,
    allowProposedApi: true,
  };

  function normalizeLayout(value) {
    const count = value && value.panes === 4 ? 4 : value && value.panes === 2 ? 2 : 1;
    const direction = value && value.direction === 'column' ? 'column' : 'row';
    return { panes: count, direction };
  }

  function gridClass(next) {
    if (next.panes === 1) return 'layout-1';
    if (next.panes === 4) return 'layout-4';
    return next.direction === 'column' ? 'layout-2-column' : 'layout-2-row';
  }

  function createPane(index, descriptor) {
    const pane = document.createElement('section');
    pane.className = 'pane';
    pane.dataset.index = String(index);
    pane.dataset.key = descriptor.key;

    grid.append(pane);

    if (descriptor.blank) {
      const blank = document.createElement('div');
      blank.className = 'blank';
      blank.textContent = blankLabel;
      pane.append(blank);
      panes.set(index, { key: descriptor.key, pane, term: null });
      return;
    }

    const host = document.createElement('div');
    host.className = 'terminal-host';
    pane.append(host);

    const term = new Terminal(terminalOptions);
    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    try {
      fitAddon.fit();
    } catch {
      /* not laid out yet */
    }

    term.onData((data) => {
      vscode.postMessage({ type: 'input', pane: index, data });
    });
    term.onResize(({ cols, rows }) => {
      vscode.postMessage({ type: 'resize', pane: index, cols, rows });
    });

    const observer = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        /* pane hidden */
      }
    });
    observer.observe(host);

    const focus = () => {
      term.focus();
      vscode.postMessage({ type: 'focus', pane: index });
    };
    pane.addEventListener('mousedown', focus);

    panes.set(index, {
      key: descriptor.key,
      pane,
      term,
      fitAddon,
      observer,
      host,
    });
    pending.set(index, []);

    requestAnimationFrame(() => {
      try {
        fitAddon.fit();
      } catch {
        /* ignore */
      }
      term.focus();
      vscode.postMessage({ type: 'focus', pane: index });
      vscode.postMessage({
        type: 'paneReady',
        pane: index,
        key: descriptor.key,
        cols: term.cols,
        rows: term.rows,
      });
    });
  }

  function destroyPane(index) {
    const entry = panes.get(index);
    if (!entry) return;
    if (entry.observer) entry.observer.disconnect();
    if (entry.term) entry.term.dispose();
    entry.pane.remove();
    panes.delete(index);
    pending.delete(index);
  }

  function applyLayout(nextLayout, nextPanes) {
    layout = normalizeLayout(nextLayout);
    descriptors = Array.isArray(nextPanes) ? nextPanes : [];
    grid.className = gridClass(layout);

    for (let index = 0; index < layout.panes; index++) {
      const descriptor = descriptors[index] || {
        index,
        key: `blank:${index}`,
        title: blankLabel,
        blank: true,
      };
      const existing = panes.get(index);
      if (existing && existing.key === descriptor.key) {
        continue;
      }
      if (existing) destroyPane(index);
      createPane(index, descriptor);
    }

    for (const index of Array.from(panes.keys())) {
      if (index >= layout.panes) destroyPane(index);
    }
  }

  function writePane(index, data) {
    const entry = panes.get(index);
    if (entry?.term) {
      entry.term.write(data);
      return;
    }
    const buffer = pending.get(index);
    if (buffer) {
      buffer.push(data);
      if (buffer.length > 500) buffer.splice(0, buffer.length - 500);
    }
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'layout') applyLayout(message.layout, message.panes);
    else if (message.type === 'data') writePane(message.pane, message.data);
  });

  applyLayout(layout, descriptors);
  vscode.postMessage({ type: 'ready' });
})();

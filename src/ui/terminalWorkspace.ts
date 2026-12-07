import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { t } from '../i18n';
import { spawnLocalShell, sshShell, type TerminalShell } from '../core/terminalShell';
import type { SessionConfig } from '../core/types';
import type { ConnectionRecord } from '../services/connections';

export interface TerminalLayout {
  panes: 1 | 2 | 4;
  /** For two panes: side-by-side (`row`) or stacked (`column`). */
  direction: 'row' | 'column';
}

export const SINGLE_LAYOUT: TerminalLayout = { panes: 1, direction: 'row' };
export const HORIZONTAL_LAYOUT: TerminalLayout = { panes: 2, direction: 'row' };
export const VERTICAL_LAYOUT: TerminalLayout = { panes: 2, direction: 'column' };
export const QUAD_LAYOUT: TerminalLayout = { panes: 4, direction: 'row' };

export interface TerminalSourceInfo {
  kind: 'ssh' | 'local';
  title: string;
  session?: SessionConfig;
}

interface TerminalSource extends TerminalSourceInfo {
  key: string;
  openShell(dimensions: { cols: number; rows: number }): Promise<TerminalShell>;
}

interface PaneDescriptor {
  index: number;
  key: string;
  title: string;
  blank: boolean;
}

/**
 * A live terminal process/channel. It outlives its webview tab so merging
 * tabs into a split view and undoing the split does not restart the shell.
 * Output is buffered and replayed when a new webview attaches.
 */
class TerminalRuntime implements TerminalSourceInfo {
  readonly key: string;
  readonly kind: 'ssh' | 'local';
  readonly title: string;
  readonly session?: SessionConfig;
  private readonly source: TerminalSource;
  private shell: TerminalShell | undefined;
  private starting: Promise<TerminalShell> | undefined;
  private buffer = '';
  private attachment: ((data: string) => void) | undefined;
  private attachGeneration = 0;
  private dimensions = { cols: 80, rows: 24 };
  private closed = false;

  constructor(source: TerminalSource) {
    this.source = source;
    this.key = source.key;
    this.kind = source.kind;
    this.title = source.title;
    this.session = source.session;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async attach(
    onData: (data: string) => void,
    cols: number,
    rows: number,
  ): Promise<() => void> {
    const generation = ++this.attachGeneration;
    const shell = await this.ensureShell({ cols, rows });
    if (this.closed || generation !== this.attachGeneration) {
      return () => undefined;
    }
    this.attachment = onData;
    shell.resize(cols, rows);
    if (this.buffer) {
      onData(this.buffer);
    }
    return () => {
      if (this.attachment === onData) {
        this.attachment = undefined;
      }
    };
  }

  write(data: string): void {
    if (!this.closed) {
      this.shell?.write(data);
    }
  }

  resize(cols: number, rows: number): void {
    this.dimensions = { cols, rows };
    if (!this.closed) {
      this.shell?.resize(cols, rows);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.attachment = undefined;
    this.shell?.close();
    this.shell = undefined;
  }

  private async ensureShell(dimensions: { cols: number; rows: number }): Promise<TerminalShell> {
    if (this.shell) {
      return this.shell;
    }
    if (!this.starting) {
      this.starting = this.source
        .openShell(dimensions)
        .then((shell) => {
          if (this.closed) {
            shell.close();
            throw new Error('Terminal session was closed');
          }
          this.shell = shell;
          shell.onData((data) => this.handleData(data.toString('utf8')));
          shell.onClose(() => {
            this.closed = true;
          });
          shell.resize(this.dimensions.cols, this.dimensions.rows);
          return shell;
        })
        .catch((error) => {
          this.starting = undefined;
          throw error;
        });
    }
    return await this.starting;
  }

  private handleData(data: string): void {
    this.buffer += data;
    if (this.buffer.length > 2_000_000) {
      this.buffer = this.buffer.slice(-2_000_000);
    }
    this.attachment?.(data);
  }
}

/**
 * One global terminal grid in the editor area. Panes are filled, in order,
 * with the terminal sessions that have already been opened (SSH connections
 * and local terminals). Missing sessions leave a blank pane; the same SSH
 * connection is never cloned to fill extra panes.
 */
export class TerminalWorkspace implements vscode.Disposable {
  private readonly sessionPanels = new Map<string, TerminalPanel>();
  private readonly sources = new Map<string, TerminalRuntime>();
  private readonly keepForSplit = new Set<string>();
  private splitPanel: TerminalPanel | undefined;
  private mergedKeys: string[] = [];
  private splitLayout: TerminalLayout = QUAD_LAYOUT;
  private activePanel: TerminalPanel | undefined;

  constructor(
    private readonly mediaRoot: vscode.Uri,
    private readonly output: vscode.OutputChannel,
  ) {}

  /** Open (or reveal) the SSH session's own terminal tab. */
  async open(record: ConnectionRecord): Promise<void> {
    await this.closeBottomPanel();
    const key = `ssh:${record.id}`;
    const existing = this.sources.get(key);
    if (!existing || existing.isClosed) {
      this.sources.set(
        key,
        new TerminalRuntime({
          key,
          kind: 'ssh',
          title: record.session.name,
          session: record.session,
          openShell: async (dimensions) =>
            sshShell(
              await record.connection.openShell({
                cols: Math.max(20, dimensions.cols),
                rows: Math.max(5, dimensions.rows),
              }),
            ),
        }),
      );
    }
    this.createSessionPanel(key);
  }

  /** Open (or reveal) a local session's own terminal tab. */
  async openLocal(session: SessionConfig): Promise<void> {
    await this.closeBottomPanel();
    const key = `local:${session.id}`;
    const existing = this.sources.get(key);
    if (!existing || existing.isClosed) {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
      const scriptPath = path.join(this.mediaRoot.fsPath, 'local-pty.py');
      const shell = process.env.SHELL || '/bin/zsh';
      this.sources.set(
        key,
        new TerminalRuntime({
          key,
          kind: 'local',
          title: session.name,
          session,
          openShell: async (dimensions) =>
            spawnLocalShell({
              scriptPath,
              cwd,
              shell,
              dimensions: {
                cols: Math.max(20, dimensions.cols),
                rows: Math.max(5, dimensions.rows),
              },
            }),
        }),
      );
    }
    this.createSessionPanel(key);
  }

  /**
   * Merge the first 1/2/4 terminal tabs (current tab order) into the split
   * tab. Selecting a layout never creates another connection and never
   * auto-splits a newly opened tab.
   */
  setLayoutForActive(layout: TerminalLayout): boolean {
    if (!this.activePanel) {
      return false;
    }
    const normalized = normalizeLayout(layout);
    if (this.activePanel !== this.splitPanel && normalized.panes === 1) {
      // "Single" on a session tab simply keeps that tab as-is.
      return true;
    }
    this.splitLayout = normalized;

    if (this.activePanel === this.splitPanel) {
      this.ensureMerged(normalized.panes);
      this.updateSplit();
      return true;
    }

    this.ensureMerged(normalized.panes);
    if (this.mergedKeys.length === 0) {
      return false;
    }
    if (!this.splitPanel) {
      this.splitPanel = this.createSplitPanel(normalized);
    } else {
      this.updateSplit();
    }
    this.splitPanel.reveal();
    this.setActive(this.splitPanel);
    return true;
  }

  /** Restore the merged tabs and close the split tab. */
  undoSplit(): boolean {
    if (!this.splitPanel) {
      return false;
    }
    const keys = [...this.mergedKeys];
    const panel = this.splitPanel;
    this.splitPanel = undefined;
    this.mergedKeys = [];
    panel.dispose();
    this.restoreTabs(keys);
    return true;
  }

  activeInfo(): TerminalSourceInfo | undefined {
    const panel = this.activePanel;
    if (!panel) {
      return undefined;
    }
    const key =
      panel === this.splitPanel ? this.mergedKeys[panel.activePane] : panel.ownerKey;
    const source = key ? this.sources.get(key) : undefined;
    return source ? { kind: source.kind, title: source.title, session: source.session } : undefined;
  }

  disposeForSession(sessionId: string): void {
    const keys = [...this.sources.values()]
      .filter((source) => source.session?.id === sessionId)
      .map((source) => source.key);
    for (const key of keys) {
      this.sources.get(key)?.close();
      this.sources.delete(key);
      this.sessionPanels.get(key)?.dispose();
      this.sessionPanels.delete(key);
      this.mergedKeys = this.mergedKeys.filter((merged) => merged !== key);
    }
    if (this.splitPanel) {
      if (this.mergedKeys.length === 0) {
        const panel = this.splitPanel;
        this.splitPanel = undefined;
        panel.dispose();
      } else {
        this.updateSplit();
      }
    }
  }

  dispose(): void {
    const split = this.splitPanel;
    this.splitPanel = undefined;
    this.mergedKeys = [];
    for (const panel of [...this.sessionPanels.values()]) {
      panel.dispose();
    }
    this.sessionPanels.clear();
    split?.dispose();
    for (const runtime of this.sources.values()) {
      runtime.close();
    }
    this.sources.clear();
    this.setActive(undefined);
  }

  private createSessionPanel(key: string): void {
    const existing = this.sessionPanels.get(key);
    if (existing) {
      existing.reveal();
      this.setActive(existing);
      return;
    }
    const source = this.sources.get(key);
    if (!source) {
      return;
    }
    const panel = new TerminalPanel(
      this.mediaRoot,
      this.output,
      this.uniqueTitle(source.title),
      key,
      (sourceKey, onData, cols, rows) => this.attachSession(sourceKey, onData, cols, rows),
      (sourceKey, data) => this.writeSession(sourceKey, data),
      (sourceKey, cols, rows) => this.resizeSession(sourceKey, cols, rows),
      () => {
        if (this.sessionPanels.get(key) === panel) {
          this.sessionPanels.delete(key);
        }
        if (!this.keepForSplit.delete(key)) {
          this.sources.get(key)?.close();
          this.sources.delete(key);
        }
        if (this.activePanel === panel) {
          this.setActive(undefined);
        }
      },
      (active) => this.handlePanelActive(panel, active),
    );
    this.sessionPanels.set(key, panel);
    panel.update(SINGLE_LAYOUT, this.descriptorsFor([source]));
    panel.reveal();
    this.setActive(panel);
  }

  private createSplitPanel(layout: TerminalLayout): TerminalPanel {
    const panel = new TerminalPanel(
      this.mediaRoot,
      this.output,
      t('VSMoba Split', 'VSMoba 分屏'),
      undefined,
      (sourceKey, onData, cols, rows) => this.attachSession(sourceKey, onData, cols, rows),
      (sourceKey, data) => this.writeSession(sourceKey, data),
      (sourceKey, cols, rows) => this.resizeSession(sourceKey, cols, rows),
      () => {
        if (this.splitPanel !== panel) {
          return;
        }
        const keys = [...this.mergedKeys];
        this.splitPanel = undefined;
        this.mergedKeys = [];
        if (this.activePanel === panel) {
          this.setActive(undefined);
        }
        this.restoreTabs(keys);
      },
      (active) => this.handlePanelActive(panel, active),
    );
    panel.update(layout, this.splitDescriptors(layout));
    return panel;
  }

  private ensureMerged(panes: number): void {
    while (this.mergedKeys.length < panes) {
      const next = this.orderedSessionPanels().find(
        (panel) => panel.ownerKey && !this.mergedKeys.includes(panel.ownerKey),
      );
      if (!next?.ownerKey) {
        break;
      }
      const key = next.ownerKey;
      this.mergedKeys.push(key);
      this.sessionPanels.delete(key);
      this.keepForSplit.add(key);
      next.dispose();
    }
  }

  private orderedSessionPanels(): TerminalPanel[] {
    const labels = vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label));
    const positions = new Map(labels.map((label, index) => [label, index]));
    return [...this.sessionPanels.values()].sort((left, right) => {
      const leftIndex = positions.get(left.panel.title) ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = positions.get(right.panel.title) ?? Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    });
  }

  private updateSplit(): void {
    if (!this.splitPanel) {
      return;
    }
    this.splitPanel.update(this.splitLayout, this.splitDescriptors(this.splitLayout));
  }

  private splitDescriptors(layout: TerminalLayout): PaneDescriptor[] {
    return Array.from({ length: layout.panes }, (_, index) => {
      const key = this.mergedKeys[index];
      const source = key ? this.sources.get(key) : undefined;
      if (source) {
        return { index, key: source.key, title: source.title, blank: false };
      }
      return { index, key: `blank:${index}`, title: t('Blank', '空白'), blank: true };
    });
  }

  private restoreTabs(keys: string[]): void {
    let last: TerminalPanel | undefined;
    for (const key of keys) {
      if (!this.sources.has(key)) {
        continue;
      }
      const panel = this.sessionPanels.get(key);
      if (!panel) {
        this.createSessionPanel(key);
      }
      last = this.sessionPanels.get(key);
    }
    if (last) {
      last.reveal();
      this.setActive(last);
    }
  }

  private handlePanelActive(panel: TerminalPanel, active: boolean): void {
    if (active) {
      this.setActive(panel);
      return;
    }
    if (this.activePanel === panel) {
      setTimeout(() => {
        if (this.activePanel === panel && !panel.panel.active) {
          this.setActive(this.findVisiblePanel());
        }
      }, 0);
    }
  }

  private findVisiblePanel(): TerminalPanel | undefined {
    if (this.splitPanel?.panel.active) {
      return this.splitPanel;
    }
    return [...this.sessionPanels.values()].find((panel) => panel.panel.active);
  }

  private async attachSession(
    key: string,
    onData: (data: string) => void,
    cols: number,
    rows: number,
  ): Promise<() => void> {
    const runtime = this.sources.get(key);
    if (!runtime) {
      throw new Error('Terminal session is no longer available');
    }
    return await runtime.attach(onData, cols, rows);
  }

  private writeSession(key: string, data: string): void {
    this.sources.get(key)?.write(data);
  }

  private resizeSession(key: string, cols: number, rows: number): void {
    this.sources.get(key)?.resize(cols, rows);
  }

  private descriptorsFor(list: Array<{ key: string; title: string }>): PaneDescriptor[] {
    return list.map((source, index) => ({
      index,
      key: source.key,
      title: source.title,
      blank: false,
    }));
  }

  private uniqueTitle(base: string): string {
    const titles = new Set<string>();
    for (const panel of this.sessionPanels.values()) {
      titles.add(panel.panel.title);
    }
    if (this.splitPanel) {
      titles.add(this.splitPanel.panel.title);
    }
    if (!titles.has(base)) {
      return base;
    }
    let index = 2;
    while (titles.has(`${base} (${index})`)) {
      index++;
    }
    return `${base} (${index})`;
  }

  private async closeBottomPanel(): Promise<void> {
    await vscode.commands
      .executeCommand('workbench.action.closePanel')
      .then(undefined, () => undefined);
  }

  private setActive(panel: TerminalPanel | undefined): void {
    this.activePanel = panel;
    const splitActive = Boolean(panel && panel === this.splitPanel);
    void vscode.commands.executeCommand('setContext', 'vsmoba.terminalActive', Boolean(panel));
    void vscode.commands.executeCommand('setContext', 'vsmoba.splitActive', splitActive);
  }
}

class TerminalPanel implements vscode.Disposable {
  readonly panel: vscode.WebviewPanel;
  activePane = 0;
  private layout: TerminalLayout = SINGLE_LAYOUT;
  private descriptors: PaneDescriptor[] = [];
  private readonly channels = new Map<number, { key: string; detach: () => void }>();
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly mediaRoot: vscode.Uri,
    private readonly output: vscode.OutputChannel,
    title: string,
    readonly ownerKey: string | undefined,
    private readonly attachSession: (
      key: string,
      onData: (data: string) => void,
      cols: number,
      rows: number,
    ) => Promise<() => void>,
    private readonly writeSession: (key: string, data: string) => void,
    private readonly resizeSession: (key: string, cols: number, rows: number) => void,
    private readonly onDidDispose: () => void,
    private readonly onActiveChanged: (active: boolean) => void,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'vsmoba.terminal',
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(mediaRoot, 'webview')],
      },
    );
    this.panel.iconPath = vscode.Uri.joinPath(mediaRoot, 'remote.svg');
    this.panel.webview.html = this.renderHtml();

    this.disposables.push(
      this.panel.onDidDispose(() => {
        this.cleanup();
        this.onDidDispose();
      }),
      this.panel.onDidChangeViewState(() => {
        this.onActiveChanged(this.panel.active);
      }),
      this.panel.webview.onDidReceiveMessage((message) => {
        void this.handleMessage(message);
      }),
    );
  }

  update(layout: TerminalLayout, descriptors: PaneDescriptor[]): void {
    this.layout = layout;
    this.descriptors = descriptors;
    for (const [pane, entry] of [...this.channels]) {
      const descriptor = descriptors[pane];
      if (!descriptor || descriptor.blank || descriptor.key !== entry.key) {
        entry.detach();
        this.channels.delete(pane);
      }
    }
    this.post({ type: 'layout', layout, panes: descriptors });
  }

  reveal(): void {
    this.panel.reveal();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.cleanup();
    this.panel.dispose();
  }

  private cleanup(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const entry of this.channels.values()) {
      entry.detach();
    }
    this.channels.clear();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  private async handleMessage(message: {
    type?: string;
    pane?: number;
    key?: string;
    data?: string;
    cols?: number;
    rows?: number;
  }): Promise<void> {
    if (this.disposed) {
      return;
    }
    switch (message.type) {
      case 'ready':
        this.post({ type: 'layout', layout: this.layout, panes: this.descriptors });
        break;
      case 'focus':
        this.activePane = Number(message.pane ?? 0);
        break;
      case 'paneReady': {
        const pane = Number(message.pane ?? 0);
        const descriptor = this.descriptors[pane];
        if (!descriptor || descriptor.blank || descriptor.key !== message.key) {
          return;
        }
        await this.ensureAttachment(pane, descriptor, message.cols ?? 80, message.rows ?? 24);
        break;
      }
      case 'input': {
        const pane = Number(message.pane ?? 0);
        const entry = this.channels.get(pane);
        if (entry) {
          this.writeSession(entry.key, message.data ?? '');
        }
        break;
      }
      case 'resize': {
        const pane = Number(message.pane ?? 0);
        const entry = this.channels.get(pane);
        if (entry && message.cols && message.rows) {
          this.resizeSession(entry.key, message.cols, message.rows);
        }
        break;
      }
      default:
        break;
    }
  }

  private async ensureAttachment(
    pane: number,
    descriptor: PaneDescriptor,
    cols: number,
    rows: number,
  ): Promise<void> {
    const existing = this.channels.get(pane);
    if (existing?.key === descriptor.key) {
      this.resizeSession(descriptor.key, cols, rows);
      return;
    }
    if (existing) {
      existing.detach();
      this.channels.delete(pane);
    }
    try {
      const detach = await this.attachSession(
        descriptor.key,
        (data) => this.post({ type: 'data', pane, data }),
        cols,
        rows,
      );
      if (this.disposed) {
        detach();
        return;
      }
      const current = this.descriptors[pane];
      if (!current || current.key !== descriptor.key) {
        detach();
        return;
      }
      this.channels.set(pane, { key: descriptor.key, detach });
    } catch (error) {
      this.output.appendLine(`[VSMoba] failed to open terminal ${descriptor.title}: ${String(error)}`);
    }
  }

  private post(message: unknown): void {
    if (this.disposed) {
      return;
    }
    void this.panel.webview.postMessage(message);
  }

  private renderHtml(): string {
    const webview = this.panel.webview;
    const base = vscode.Uri.joinPath(this.mediaRoot, 'webview');
    const nonce = randomBytes(16).toString('base64');
    const xtermJs = webview.asWebviewUri(vscode.Uri.joinPath(base, 'xterm.js'));
    const addonJs = webview.asWebviewUri(vscode.Uri.joinPath(base, 'addon-fit.js'));
    const terminalJs = webview.asWebviewUri(vscode.Uri.joinPath(base, 'terminal.js'));
    const xtermCss = webview.asWebviewUri(vscode.Uri.joinPath(base, 'xterm.css'));
    const csp = webview.cspSource;
    const config = JSON.stringify({
      layout: this.layout,
      panes: this.descriptors,
      blankLabel: t('Blank', '空白'),
    }).replace(/</g, '\\u003c');

    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src ${csp} 'nonce-${nonce}'; font-src ${csp}; img-src ${csp} data:;" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${xtermCss}" />
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body {
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
    font-size: 12px;
  }
  #grid { height: 100vh; display: grid; gap: 4px; padding: 4px; }
  #grid.layout-1 { grid-template-columns: 1fr; grid-template-rows: 1fr; }
  #grid.layout-2-row { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  #grid.layout-2-column { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
  #grid.layout-4 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .pane {
    display: flex; flex-direction: column; min-width: 0; min-height: 0;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25));
    border-radius: 4px; overflow: hidden;
  }
  .terminal-host { flex: 1 1 auto; min-height: 0; padding: 3px 5px; overflow: hidden; }
  .blank {
    flex: 1 1 auto; display: flex; align-items: center; justify-content: center;
    color: var(--vscode-descriptionForeground); font-size: 12px; opacity: .55;
  }
  .xterm { height: 100%; }
  .xterm-viewport { background: transparent !important; }
</style>
</head>
<body>
<main id="grid" class="layout-1"></main>
<script nonce="${nonce}">window.__VSMOBA__ = ${config};</script>
<script src="${xtermJs}"></script>
<script src="${addonJs}"></script>
<script src="${terminalJs}"></script>
</body>
</html>`;
  }
}

function normalizeLayout(layout: TerminalLayout): TerminalLayout {
  if (layout.panes === 4) {
    return QUAD_LAYOUT;
  }
  if (layout.panes === 2) {
    return { panes: 2, direction: layout.direction === 'column' ? 'column' : 'row' };
  }
  return SINGLE_LAYOUT;
}

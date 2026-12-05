import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { HostKeyStore } from './core/hostKeys';
import type { SessionConfig } from './core/types';
import { REMOTE_SCHEME, RemoteFileSystemProvider } from './fs/remoteFsProvider';
import { t } from './i18n';
import { ConnectionManager, type ConnectionRecord } from './services/connections';
import { SessionStore } from './services/sessionStore';
import { FilesTreeProvider } from './ui/filesTree';
import { SessionForm } from './ui/sessionForm';
import { SessionsTreeProvider } from './ui/sessionsTree';
import { TerminalWorkspace } from './ui/terminalWorkspace';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('VSMoba');
  context.subscriptions.push(output);

  const store = new SessionStore(context);
  await store.initialize();
  const hostKeys = new HostKeyStore(context.globalState);
  const connections = new ConnectionManager(hostKeys, output);
  context.subscriptions.push(connections);

  const fsProvider = new RemoteFileSystemProvider(connections);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(REMOTE_SCHEME, fsProvider, {
      isCaseSensitive: true,
      isReadonly: false,
    }),
  );

  const terminals = new TerminalWorkspace(vscode.Uri.joinPath(context.extensionUri, 'media'), output);
  context.subscriptions.push(terminals);

  const filesProvider = new FilesTreeProvider(connections);
  const filesView = vscode.window.createTreeView('vsmoba.files', {
    treeDataProvider: filesProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(filesView);

  const sessionsProvider = new SessionsTreeProvider(store, connections);
  const sessionsView = vscode.window.createTreeView('vsmoba.sessions', {
    treeDataProvider: sessionsProvider,
  });
  context.subscriptions.push(sessionsView);

  const openConnection = async (
    session: SessionConfig,
    options: { forceNew?: boolean; openTerminal?: boolean } = {},
  ): Promise<ConnectionRecord> => {
    const record = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t(`VSMoba: connecting to ${session.name}…`, `VSMoba：正在连接 ${session.name}…`),
      },
      async () => connections.connect(session, { forceNew: options.forceNew }),
    );

    // Make sure the vsmoba activity bar is visible so the remote file tree is
    // front and center as soon as the session is up.
    await vscode.commands
      .executeCommand('workbench.view.extension.vsmoba')
      .then(undefined, () => undefined);
    filesProvider.refresh();

    if (options.openTerminal !== false) {
      await vscode.commands.executeCommand('workbench.action.closePanel').then(undefined, () => undefined);
      await terminals.open(record);
    }
    return record;
  };

  const form = new SessionForm(context.extensionUri, store, async (session) => {
    await openConnection(session);
  });

  registerCommands(context, {
    store,
    openConnection,
    connections,
    terminals,
    files: filesProvider,
    filesView,
    sessions: sessionsProvider,
    form,
    output,
  });

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  statusItem.name = 'VSMoba';
  statusItem.command = 'vsmoba.showConnections';
  context.subscriptions.push(statusItem);

  const updateStatus = (): void => {
    const count = connections.count();
    if (count === 0) {
      statusItem.hide();
      return;
    }
    statusItem.text = `$(remote) ${count} SSH`;
    statusItem.tooltip = t(
      [
      `${count} active VSMoba connection${count === 1 ? '' : 's'}`,
      ...connections.list().map(
        (record) =>
          `• ${record.session.name} — ${record.session.username}@${record.session.host}`,
      ),
      '',
        'Click to open the connection list.',
      ].join('\n'),
      [
        `${count} 个活动的 VSMoba 连接`,
        ...connections.list().map((record) => `• ${record.session.name} — ${record.session.username}@${record.session.host}`),
        '',
        '点击查看连接列表。',
      ].join('\n'),
    );
    statusItem.show();
  };

  const updateContexts = (): void => {
    void vscode.commands.executeCommand('setContext', 'vsmoba.hasSession', store.list().length > 0);
    void vscode.commands.executeCommand('setContext', 'vsmoba.hasConnection', connections.count() > 0);
  };

  store.onDidChange(() => {
    updateStatus();
    updateContexts();
  });
  connections.onDidChange(() => {
    updateStatus();
    updateContexts();
  });

  updateStatus();
  updateContexts();

  if (store.list().length === 0) {
    output.appendLine('VSMoba ready. Create a session from the VSMoba activity bar.');
  }
}

export function deactivate(): void {
  // Resources are disposed through the extension context subscriptions.
}

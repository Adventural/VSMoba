import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import * as vscode from 'vscode';
import {
  basenameRemote,
  dirnameRemote,
  ensureDirRemote,
  joinRemote,
  removeRemote,
  renameRemote,
  writeRemoteFile,
} from './core/sftp';
import { parseSshConfig } from './core/sshConfig';
import type { SessionConfig } from './core/types';
import { makeRemoteUri } from './fs/remoteFsProvider';
import { t } from './i18n';
import type { ConnectionManager, ConnectionRecord } from './services/connections';
import type { SessionStore } from './services/sessionStore';
import type { FilesNode, FilesTreeProvider } from './ui/filesTree';
import { SessionTreeItem, type SessionsTreeProvider } from './ui/sessionsTree';
import type { SessionForm } from './ui/sessionForm';
import {
  HORIZONTAL_LAYOUT,
  QUAD_LAYOUT,
  SINGLE_LAYOUT,
  VERTICAL_LAYOUT,
  type TerminalWorkspace,
} from './ui/terminalWorkspace';
import { errorMessage, isUserCancelled } from './util/errors';

export interface CommandDeps {
  store: SessionStore;
  openConnection(
    session: SessionConfig,
    options?: { forceNew?: boolean; openTerminal?: boolean },
  ): Promise<ConnectionRecord>;
  connections: ConnectionManager;
  terminals: TerminalWorkspace;
  files: FilesTreeProvider;
  filesView: vscode.TreeView<FilesNode>;
  sessions: SessionsTreeProvider;
  form: SessionForm;
  output: vscode.OutputChannel;
}

function isSessionConfig(value: unknown): value is SessionConfig {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as SessionConfig).id === 'string' &&
    typeof (value as SessionConfig).host === 'string'
  );
}

function isFilesNode(value: unknown): value is FilesNode {
  return typeof value === 'object' && value !== null && typeof (value as FilesNode).kind === 'string';
}

export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const { store, connections, terminals, files, filesView } = deps;

  const guard =
    <Args extends unknown[]>(handler: (...args: Args) => Promise<void> | void) =>
    async (...args: Args): Promise<void> => {
      try {
        await handler(...args);
      } catch (error) {
        if (isUserCancelled(error)) {
          return;
        }
        deps.output.appendLine(`[error] ${errorMessage(error)}`);
        void vscode.window.showErrorMessage(`vsmoba: ${errorMessage(error)}`);
      }
    };

  const register = (id: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  async function resolveSession(argument?: unknown): Promise<SessionConfig | undefined> {
    if (argument instanceof SessionTreeItem) {
      return argument.session;
    }
    if (isSessionConfig(argument)) {
      return argument;
    }
    if (typeof argument === 'string') {
      return store.get(argument);
    }
    const sessions = store.list();
    if (sessions.length === 0) {
      await deps.form.open();
      return undefined;
    }
    if (sessions.length === 1) {
      return sessions[0];
    }
    const picked = await vscode.window.showQuickPick(
      sessions.map((session) => ({
        label: session.name,
        description: `${session.username}@${session.host}:${session.port}`,
        session,
      })),
      { placeHolder: t('Select an SSH session', '选择 SSH 会话') },
    );
    return picked?.session;
  }

  function selectedNode(argument?: unknown): FilesNode | undefined {
    if (isFilesNode(argument)) {
      return argument;
    }
    return filesView.selection[0];
  }

  function requireConnection(sessionId: string) {
    const record = connections.getForSession(sessionId);
    if (!record) {
      throw new Error(t('This session is not connected.', '该会话尚未连接。'));
    }
    return record;
  }

  function validateName(value: string): string | undefined {
    if (!value) {
      return t('A name is required.', '请输入名称。');
    }
    if (value.includes('/') || value.includes('\\')) {
      return t('The name cannot contain slashes.', '名称不能包含斜杠。');
    }
    if (value === '.' || value === '..') {
      return t('That name is reserved.', '该名称被保留，不能使用。');
    }
    return undefined;
  }

  async function fastPut(sftp: SFTPWrapper, local: string, remote: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(local, remote, (error) => (error ? reject(error) : resolve()));
    });
  }

  async function fastGet(sftp: SFTPWrapper, remote: string, local: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(remote, local, (error) => (error ? reject(error) : resolve()));
    });
  }

  async function closeTabsUnder(uri: vscode.Uri): Promise<void> {
    const prefix = uri.path.endsWith('/') ? uri.path : `${uri.path}/`;
    const tabs: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (!(tab.input instanceof vscode.TabInputText)) {
          continue;
        }
        const candidate = tab.input.uri;
        if (
          candidate.authority === uri.authority &&
          (candidate.path === uri.path || candidate.path.startsWith(prefix))
        ) {
          tabs.push(tab);
        }
      }
    }
    if (tabs.length > 0) {
      await vscode.window.tabGroups.close(tabs);
    }
  }

  function parseSshTarget(input: string): { username: string; host: string; port: number; identityFile?: string } | undefined {
    const tokens = input.trim().split(/\s+/).filter(Boolean);
    if (tokens[0]?.toLowerCase() === 'ssh') {
      tokens.shift();
    }
    let port = 22;
    let identityFile: string | undefined;
    let target: string | undefined;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token === '-p' || token === '-P') {
        const parsed = Number.parseInt(tokens[++index] ?? '', 10);
        if (Number.isFinite(parsed)) {
          port = parsed;
        }
        continue;
      }
      if (token === '-i') {
        const value = tokens[++index];
        if (value && !value.startsWith('-')) {
          identityFile = value;
        }
        continue;
      }
      if (token.startsWith('-')) {
        continue;
      }
      if (!target) {
        target = token;
      }
    }
    if (!target) {
      return undefined;
    }
    const at = target.lastIndexOf('@');
    const username = at > 0 ? target.slice(0, at) : process.env.USER || 'root';
    const host = at > 0 ? target.slice(at + 1) : target;
    if (!host || host.includes('/')) {
      return undefined;
    }
    return { username, host, port, identityFile };
  }

  async function sshConfigEntry(alias: string) {
    try {
      const text = await fs.readFile(path.join(homedir(), '.ssh', 'config'), 'utf8');
      return parseSshConfig(text).find(
        (entry) => entry.alias.toLowerCase() === alias.toLowerCase(),
      );
    } catch {
      return undefined;
    }
  }

  async function promptRemoteSsh(): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: t('Remote SSH', '远程 SSH'),
      prompt: t(
        'Enter ssh user@host (optionally -p port / -i key), e.g. ssh -i ~/.ssh/id_rsa root@192.168.1.10',
        '输入 ssh user@host（可带 -p 端口或 -i 私钥），例如 ssh -i ~/.ssh/id_rsa root@192.168.1.10',
      ),
      placeHolder: 'ssh -i ~/.ssh/id_rsa root@192.168.1.10 -p 22',
      ignoreFocusOut: true,
      validateInput: (value) =>
        parseSshTarget(value) ? undefined : t('Use the form ssh user@host', '格式：ssh user@host'),
    });
    if (!input) {
      return;
    }
    const parsed = parseSshTarget(input);
    if (!parsed) {
      return;
    }
    const config = await sshConfigEntry(parsed.host);
    const host = config?.hostName ?? parsed.host;
    const port = config?.port ?? parsed.port;
    const username = config?.user ?? parsed.username;
    const identityFile = parsed.identityFile ?? config?.identityFile;
    const existing = store.find(host, port, username);
    const session =
      existing ??
      (await store.add({
        name: `${username}@${host}`,
        host,
        port,
        username,
        authMethod: identityFile ? 'privateKey' : 'auto',
        privateKeyPath: identityFile,
        remoteRoot: '~',
      }));
    await deps.openConnection(session);
  }

  async function createLocalSession(): Promise<SessionConfig> {
    const base = t('Local Terminal', '本机终端');
    const names = new Set(store.list().map((session) => session.name));
    let name = base;
    let index = 2;
    while (names.has(name)) {
      name = `${base} ${index++}`;
    }
    return await store.add({
      kind: 'local',
      name,
      host: '',
      port: 0,
      username: '',
      authMethod: 'password',
      remoteRoot: '',
    });
  }

  register(
    'vsmoba.newSession',
    guard(async () => {
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: `$(terminal) ${t('Local Terminal', '本机终端')}`,
            description: t('Open a local shell', '打开本机 shell'),
            value: 'local' as const,
          },
          {
            label: `$(remote-explorer) ${t('Remote SSH', '远程 SSH')}`,
            description: 'ssh user@host',
            value: 'remote' as const,
          },
        ],
        { placeHolder: t('Create a new connection', '新建连接') },
      );
      if (!choice) {
        return;
      }
      if (choice.value === 'local') {
        const session = await createLocalSession();
        await terminals.openLocal(session);
      } else {
        await promptRemoteSsh();
      }
    }),
  );

  register(
    'vsmoba.newSessionManual',
    guard(async () => {
      await deps.form.open();
    }),
  );

  register(
    'vsmoba.newLocalTerminal',
    guard(async () => {
      const session = await createLocalSession();
      await terminals.openLocal(session);
    }),
  );

  register(
    'vsmoba.importSshConfig',
    guard(async () => {
      const configPath = path.join(homedir(), '.ssh', 'config');
      let text: string;
      try {
        text = await fs.readFile(configPath, 'utf8');
      } catch {
        throw new Error(`No ssh config found at ${configPath}`);
      }
      const entries = parseSshConfig(text);
      if (entries.length === 0) {
        void vscode.window.showInformationMessage(
          t('No importable hosts were found in ~/.ssh/config.', '~/.ssh/config 中没有可导入的主机。'),
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        entries.map((entry) => ({
          label: entry.alias,
          description: `${entry.user ? `${entry.user}@` : ''}${entry.hostName ?? entry.alias}${
            entry.port ? `:${entry.port}` : ''
          }`,
          detail: entry.identityFile ? `key: ${entry.identityFile}` : undefined,
          entry,
        })),
        { placeHolder: t('Import a host from ~/.ssh/config', '从 ~/.ssh/config 导入主机') },
      );
      if (!picked) {
        return;
      }
      const { entry } = picked;
      const host = entry.hostName ?? entry.alias;
      const port = entry.port ?? 22;
      const username = entry.user ?? process.env.USER ?? '';
      const existing = store.find(host, port, username);
      const session =
        existing ??
        (await store.add({
          name: entry.alias,
          host,
          port,
          username,
          authMethod: entry.identityFile ? 'privateKey' : 'auto',
          privateKeyPath: entry.identityFile,
          remoteRoot: '~',
        }));
      await deps.openConnection(session);
    }),
  );

  register(
    'vsmoba.connectSession',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      if (session.kind === 'local') {
        await terminals.openLocal(session);
        return;
      }
      const existing = connections.getForSession(session.id);
      if (existing) {
        await vscode.commands.executeCommand('workbench.view.extension.vsmoba');
        files.refresh();
        await terminals.open(existing);
        return;
      }
      await deps.openConnection(session);
    }),
  );

  register(
    'vsmoba.disconnectSession',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      terminals.disposeForSession(session.id);
      if (session.kind !== 'local') {
        connections.disconnectSession(session.id);
        files.refresh();
      }
    }),
  );

  register(
    'vsmoba.newTerminal',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      if (session.kind === 'local') {
        await terminals.openLocal(session);
        return;
      }
      const existing = connections.getForSession(session.id);
      if (existing) {
        await terminals.open(existing);
        return;
      }
      await deps.openConnection(session);
    }),
  );

  register(
    'vsmoba.openTerminalInEditor',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      const existing = connections.getForSession(session.id);
      if (existing) {
        await terminals.open(existing);
        return;
      }
      const record = await deps.openConnection(session, { openTerminal: false });
      await terminals.open(record);
    }),
  );

  const applyLayout = (layout: typeof SINGLE_LAYOUT) =>
    guard(async () => {
      if (!terminals.setLayoutForActive(layout)) {
        void vscode.window.showWarningMessage(
          t('Open a VSMoba terminal first.', '请先打开一个 VSMoba 终端。'),
        );
      }
    });

  register('vsmoba.layoutSingle', applyLayout(SINGLE_LAYOUT));
  register('vsmoba.layoutHorizontal', applyLayout(HORIZONTAL_LAYOUT));
  register('vsmoba.layoutVertical', applyLayout(VERTICAL_LAYOUT));
  register('vsmoba.layoutQuad', applyLayout(QUAD_LAYOUT));

  register(
    'vsmoba.splitUndo',
    guard(async () => {
      if (!terminals.undoSplit()) {
        void vscode.window.showWarningMessage(
          t('There is no split view to undo.', '没有可撤销的分屏。'),
        );
      }
    }),
  );

  register(
    'vsmoba.duplicateTerminal',
    guard(async () => {
      const info = terminals.activeInfo();
      if (!info) {
        void vscode.window.showWarningMessage(
          t('Open a VSMoba terminal first.', '请先打开一个 VSMoba 终端。'),
        );
        return;
      }
      if (info.kind === 'local' && info.session) {
        const copy = await store.duplicate(info.session.id);
        await terminals.openLocal(copy);
        return;
      }
      if (info.session) {
        await deps.openConnection(info.session, { forceNew: true });
      }
    }),
  );

  register(
    'vsmoba.duplicateSession',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      if (session.kind === 'local') {
        const copy = await store.duplicate(session.id);
        await terminals.openLocal(copy);
        return;
      }
      await deps.openConnection(session, { forceNew: true });
    }),
  );

  register(
    'vsmoba.duplicateConfig',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      const copy = await store.duplicate(session.id);
      deps.sessions.refresh();
      void vscode.window.showInformationMessage(t(`Created session "${copy.name}".`, `已创建会话“${copy.name}”。`));
    }),
  );

  register(
    'vsmoba.editSession',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      if (session.kind === 'local') {
        const name = await vscode.window.showInputBox({
          title: t('Rename local terminal', '重命名本机终端'),
          value: session.name,
          ignoreFocusOut: true,
          validateInput: (value) => (value.trim() ? undefined : t('Name is required.', '请输入名称。')),
        });
        if (!name) {
          return;
        }
        await store.update(session.id, {
          kind: 'local',
          name: name.trim(),
          host: '',
          port: 0,
          username: '',
          authMethod: 'password',
          remoteRoot: '',
        });
        return;
      }
      await deps.form.open(session);
    }),
  );

  register(
    'vsmoba.deleteSession',
    guard(async (argument?: unknown) => {
      const session = await resolveSession(argument);
      if (!session) {
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        t(`Delete the session "${session.name}"?`, `删除会话“${session.name}”？`),
        { modal: true, detail: t('The session configuration is removed from this workspace.', '该会话配置会从当前工作区删除。') },
        t('Delete', '删除'),
      );
      if (confirm !== t('Delete', '删除')) {
        return;
      }
      terminals.disposeForSession(session.id);
      if (session.kind !== 'local') {
        connections.disconnectSession(session.id);
        files.refresh();
      }
      await store.remove(session.id);
      deps.sessions.refresh();
    }),
  );

  register(
    'vsmoba.refreshFiles',
    guard(async () => {
      files.refresh();
    }),
  );

  register(
    'vsmoba.openFile',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind !== 'file') {
        return;
      }
      await vscode.window.showTextDocument(makeRemoteUri(node.sessionId, node.path), {
        preview: true,
      });
    }),
  );

  register(
    'vsmoba.openFileToSide',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind !== 'file') {
        return;
      }
      await vscode.window.showTextDocument(makeRemoteUri(node.sessionId, node.path), {
        viewColumn: vscode.ViewColumn.Beside,
        preview: false,
      });
    }),
  );

  register(
    'vsmoba.newFile',
    guard(async (argument?: unknown) => {
      const directory = files.resolveDirectory(selectedNode(argument));
      if (!directory) {
        throw new Error(t('Connect a session first.', '请先连接一个会话。'));
      }
      const name = await vscode.window.showInputBox({
        prompt: t('New remote file', '新建远程文件'),
        placeHolder: 'notes.txt',
        ignoreFocusOut: true,
        validateInput: validateName,
      });
      if (!name) {
        return;
      }
      const record = requireConnection(directory.sessionId);
      const sftp = await record.connection.getSftp();
      const remotePath = joinRemote(directory.path, name);
      await writeRemoteFile(sftp, remotePath, new Uint8Array(0));
      files.refresh();
      await vscode.window.showTextDocument(makeRemoteUri(directory.sessionId, remotePath), {
        preview: false,
      });
    }),
  );

  register(
    'vsmoba.newFolder',
    guard(async (argument?: unknown) => {
      const directory = files.resolveDirectory(selectedNode(argument));
      if (!directory) {
        throw new Error(t('Connect a session first.', '请先连接一个会话。'));
      }
      const name = await vscode.window.showInputBox({
        prompt: t('New remote folder', '新建远程文件夹'),
        placeHolder: 'logs',
        ignoreFocusOut: true,
        validateInput: validateName,
      });
      if (!name) {
        return;
      }
      const record = requireConnection(directory.sessionId);
      const sftp = await record.connection.getSftp();
      await ensureDirRemote(sftp, joinRemote(directory.path, name));
      files.refresh();
    }),
  );

  register(
    'vsmoba.renameEntry',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind === 'session' || node.kind === 'message') {
        return;
      }
      const name = await vscode.window.showInputBox({
        prompt: t(`Rename ${node.name}`, `重命名 ${node.name}`),
        value: node.name,
        ignoreFocusOut: true,
        validateInput: validateName,
      });
      if (!name || name === node.name) {
        return;
      }
      const record = requireConnection(node.sessionId);
      const sftp = await record.connection.getSftp();
      await renameRemote(sftp, node.path, joinRemote(dirnameRemote(node.path), name), false);
      await closeTabsUnder(makeRemoteUri(node.sessionId, node.path));
      files.refresh();
    }),
  );

  register(
    'vsmoba.deleteEntry',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind === 'session' || node.kind === 'message') {
        return;
      }
      const confirmEnabled = vscode.workspace
        .getConfiguration('vsmoba')
        .get<boolean>('sftp.confirmDelete', true);
      if (confirmEnabled) {
        const sessionName = store.get(node.sessionId)?.name ?? node.sessionId;
        const confirm = await vscode.window.showWarningMessage(
          t(`Delete "${node.name}" from ${sessionName}?`, `从 ${sessionName} 删除“${node.name}”？`),
          { modal: true, detail: node.path },
          t('Delete', '删除'),
        );
        if (confirm !== t('Delete', '删除')) {
          return;
        }
      }
      const record = requireConnection(node.sessionId);
      const sftp = await record.connection.getSftp();
      await removeRemote(sftp, node.path, true);
      await closeTabsUnder(makeRemoteUri(node.sessionId, node.path));
      files.refresh();
    }),
  );

  register(
    'vsmoba.upload',
    guard(async (argument?: unknown) => {
      const directory = files.resolveDirectory(selectedNode(argument));
      if (!directory) {
        throw new Error(t('Connect a session first.', '请先连接一个会话。'));
      }
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: t('Upload', '上传'),
      });
      if (!uris || uris.length === 0) {
        return;
      }
      const record = requireConnection(directory.sessionId);
      const sftp = await record.connection.getSftp();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t(`Uploading to ${directory.path}`, `正在上传到 ${directory.path}`),
        },
        async (progress) => {
          for (const uri of uris) {
            progress.report({ message: path.basename(uri.fsPath) });
            await fastPut(sftp, uri.fsPath, joinRemote(directory.path, path.basename(uri.fsPath)));
          }
        },
      );
      files.refresh();
      void vscode.window.showInformationMessage(
        t(`Uploaded ${uris.length} file${uris.length === 1 ? '' : 's'}.`, `已上传 ${uris.length} 个文件。`),
      );
    }),
  );

  register(
    'vsmoba.download',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind !== 'file') {
        return;
      }
      const localUri = await vscode.window.showSaveDialog({
        saveLabel: t('Download', '下载'),
        defaultUri: vscode.Uri.file(path.join(homedir(), 'Downloads', basenameRemote(node.path))),
      });
      if (!localUri) {
        return;
      }
      const record = requireConnection(node.sessionId);
      const sftp = await record.connection.getSftp();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t(`Downloading ${node.name}`, `正在下载 ${node.name}`),
        },
        async () => {
          await fastGet(sftp, node.path, localUri.fsPath);
        },
      );
      const action = await vscode.window.showInformationMessage(
        t(`Downloaded ${node.name}.`, `已下载 ${node.name}。`),
        t('Show in Finder', '在访达中显示'),
      );
      if (action === t('Show in Finder', '在访达中显示')) {
        await vscode.commands.executeCommand('revealFileInOS', localUri);
      }
    }),
  );

  register(
    'vsmoba.copyPath',
    guard(async (argument?: unknown) => {
      const node = selectedNode(argument);
      if (!node || node.kind === 'message') {
        return;
      }
      const remotePath = node.kind === 'session' ? node.root : node.path;
      await vscode.env.clipboard.writeText(remotePath);
      vscode.window.setStatusBarMessage(t(`Copied ${remotePath}`, `已复制 ${remotePath}`), 2500);
    }),
  );

  register(
    'vsmoba.showConnections',
    guard(async () => {
      const records = connections.list();
      if (records.length === 0) {
        void vscode.window.showInformationMessage(t('No active SSH connections.', '没有活动的 SSH 连接。'));
        return;
      }
      type Item = vscode.QuickPickItem & {
        action: 'terminal' | 'files' | 'disconnect';
        record?: (typeof records)[number];
      };
      const items: Item[] = [];
      for (const record of records) {
        items.push({
          label: `$(terminal) ${record.session.name}`,
          description: `${record.session.username}@${record.session.host}`,
          detail: t('Open another terminal on this session', '在此会话中打开新终端'),
          action: 'terminal',
          record,
        });
      }
      for (const record of records) {
        items.push({
          label: `$(folder) ${record.session.name}`,
          description: record.connection.remoteRoot ?? record.session.remoteRoot,
          detail: t('Show the remote files', '显示远程文件'),
          action: 'files',
          record,
        });
      }
      items.push({
        label: t('$(debug-disconnect) Disconnect all sessions', '$(debug-disconnect) 断开所有会话'),
        action: 'disconnect',
      });
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: t('vsmoba connections', 'vsmoba 连接'),
      });
      if (!picked) {
        return;
      }
      if (picked.action === 'files') {
        await vscode.commands.executeCommand('workbench.view.extension.vsmoba');
        files.refresh();
      } else if (picked.action === 'terminal' && picked.record) {
        await terminals.open(picked.record);
      } else if (picked.action === 'disconnect') {
        for (const record of records) {
          terminals.disposeForSession(record.session.id);
          record.connection.dispose();
        }
        files.refresh();
      }
    }),
  );
}

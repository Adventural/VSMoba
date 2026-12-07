import * as vscode from 'vscode';
import type { SessionConfig } from '../core/types';
import type { ConnectionManager } from '../services/connections';
import { t } from '../i18n';
import type { SessionStore } from '../services/sessionStore';

export class SessionTreeItem extends vscode.TreeItem {
  constructor(
    readonly session: SessionConfig,
    readonly connected: boolean,
  ) {
    super(session.name, vscode.TreeItemCollapsibleState.None);
    this.id = session.id;
    const local = session.kind === 'local';
    this.description = local
      ? t('Local terminal', '本地终端')
      : `${session.username}@${session.host}:${session.port}`;
    this.contextValue = local
      ? 'vsmoba.session'
      : connected
        ? 'vsmoba.session.connected'
        : 'vsmoba.session';
    this.iconPath = local
      ? new vscode.ThemeIcon('terminal')
      : connected
        ? new vscode.ThemeIcon('vm-active', new vscode.ThemeColor('charts.green'))
        : new vscode.ThemeIcon('vm');
    this.tooltip = new vscode.MarkdownString(
      [
        `**${session.name}**`,
        '',
        `\`${session.username}@${session.host}:${session.port}\``,
        '',
        t(
          `Auth: ${
            session.authMethod === 'password'
              ? 'Password'
              : session.authMethod === 'auto'
                ? 'Auto (key / agent, then password)'
                : 'Private key'
          }`,
          `认证：${
            session.authMethod === 'password'
              ? '密码'
              : session.authMethod === 'auto'
                ? '自动（密钥 / agent，失败后询问密码）'
                : '私钥'
          }`,
        ),
        t(`Root: \`${session.remoteRoot}\``, `根目录：\`${session.remoteRoot}\``),
      ].join('\n'),
    );
    this.command = {
      command: 'vsmoba.connectSession',
      title: 'Connect',
      arguments: [this],
    };
  }
}


export class SessionsTreeProvider implements vscode.TreeDataProvider<SessionTreeItem> {
  private readonly changeEmitter = new vscode.EventEmitter<SessionTreeItem | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly sessions: SessionStore,
    private readonly connections: ConnectionManager,
  ) {
    this.sessions.onDidChange(() => this.refresh());
    this.connections.onDidChange(() => this.refresh());
  }

  getTreeItem(element: SessionTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): SessionTreeItem[] {
    return this.sessions
      .list()
      .map((session) => new SessionTreeItem(session, this.connections.hasSession(session.id)));
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }
}

import * as vscode from 'vscode';
import { basenameRemote, dirnameRemote, joinRemote, listRemote } from '../core/sftp';
import type { RemoteEntry } from '../core/types';
import { makeRemoteUri } from '../fs/remoteFsProvider';
import { t } from '../i18n';
import type { ConnectionManager } from '../services/connections';

export interface SessionRootNode {
  kind: 'session';
  sessionId: string;
  sessionName: string;
  root: string;
}

export interface DirNode {
  kind: 'dir';
  sessionId: string;
  path: string;
  name: string;
  parentPath: string;
}

export interface FileNode {
  kind: 'file';
  sessionId: string;
  path: string;
  name: string;
  size: number;
  mtime: number;
  parentPath: string;
}

export interface MessageNode {
  kind: 'message';
  label: string;
  description: string;
  sessionId?: string;
}

export type FilesNode = SessionRootNode | DirNode | FileNode | MessageNode;

const FILE_ICONS: Record<string, string> = {
  '.ts': 'file-code',
  '.tsx': 'file-code',
  '.js': 'file-code',
  '.jsx': 'file-code',
  '.mjs': 'file-code',
  '.cjs': 'file-code',
  '.py': 'file-code',
  '.go': 'file-code',
  '.rs': 'file-code',
  '.c': 'file-code',
  '.h': 'file-code',
  '.cpp': 'file-code',
  '.hpp': 'file-code',
  '.java': 'file-code',
  '.rb': 'file-code',
  '.php': 'file-code',
  '.sh': 'terminal',
  '.bash': 'terminal',
  '.zsh': 'terminal',
  '.fish': 'terminal',
  '.json': 'json',
  '.jsonc': 'json',
  '.yaml': 'settings',
  '.yml': 'settings',
  '.toml': 'settings',
  '.ini': 'settings',
  '.conf': 'settings',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'code',
  '.css': 'code',
  '.scss': 'code',
  '.png': 'file-media',
  '.jpg': 'file-media',
  '.jpeg': 'file-media',
  '.gif': 'file-media',
  '.svg': 'file-media',
  '.pdf': 'file-pdf',
  '.zip': 'file-zip',
  '.gz': 'file-zip',
  '.tar': 'file-zip',
  '.sql': 'database',
  '.db': 'database',
};

function iconForFile(name: string): string {
  const lower = name.toLowerCase();
  const index = lower.lastIndexOf('.');
  if (index >= 0) {
    const icon = FILE_ICONS[lower.slice(index)];
    if (icon) {
      return icon;
    }
  }
  return 'file';
}

function humanSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export class FilesTreeProvider implements vscode.TreeDataProvider<FilesNode> {
  private readonly changeEmitter = new vscode.EventEmitter<FilesNode | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(private readonly connections: ConnectionManager) {
    this.connections.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  getParent(element: FilesNode): FilesNode | undefined {
    if (element.kind === 'session' || element.kind === 'message') {
      return undefined;
    }
    const record = this.connections.getForSession(element.sessionId);
    const root = record?.connection.remoteRoot;
    if (!root) {
      return undefined;
    }
    const parentPath = element.parentPath || dirnameRemote(element.path);
    if (parentPath === root || parentPath === element.path) {
      return this.rootNode(element.sessionId);
    }
    return {
      kind: 'dir',
      sessionId: element.sessionId,
      path: parentPath,
      name: basenameRemote(parentPath),
      parentPath: dirnameRemote(parentPath),
    };
  }

  getTreeItem(element: FilesNode): vscode.TreeItem {
    switch (element.kind) {
      case 'session':
        return this.sessionItem(element);
      case 'message': {
        const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
        item.description = element.description;
        item.contextValue = 'vsmoba.message';
        item.iconPath = new vscode.ThemeIcon('warning');
        item.tooltip = element.description;
        return item;
      }
      case 'dir': {
        const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `${element.sessionId}:${element.path}`;
        item.contextValue = 'vsmoba.dir';
        item.iconPath = new vscode.ThemeIcon('folder');
        item.tooltip = new vscode.MarkdownString(`\`${element.path}\``);
        item.resourceUri = makeRemoteUri(element.sessionId, element.path);
        return item;
      }
      case 'file': {
        const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
        item.id = `${element.sessionId}:${element.path}`;
        item.contextValue = 'vsmoba.file';
        item.iconPath = new vscode.ThemeIcon(iconForFile(element.name));
        item.description = humanSize(element.size);
        item.tooltip = new vscode.MarkdownString(
          `\`${element.path}\`\n\n${humanSize(element.size)} · ${new Date(
            element.mtime,
          ).toLocaleString()}`,
        );
        item.resourceUri = makeRemoteUri(element.sessionId, element.path);
        item.command = {
          command: 'vsmoba.openFile',
          title: t('Open', '打开'),
          arguments: [element],
        };
        return item;
      }
      default:
        return new vscode.TreeItem('');
    }
  }

  private sessionItem(node: SessionRootNode): vscode.TreeItem {
    const index = this.connectedSessions().findIndex((root) => root.sessionId === node.sessionId);
    const item = new vscode.TreeItem(
      node.sessionName,
      index === 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
    );
    item.id = `vsmoba:root:${node.sessionId}`;
    item.description = node.root;
    item.contextValue = 'vsmoba.dir';
    item.iconPath = new vscode.ThemeIcon('remote');
    item.tooltip = new vscode.MarkdownString(`**${node.sessionName}**\n\n\`${node.root}\``);
    item.resourceUri = makeRemoteUri(node.sessionId, node.root);
    return item;
  }

  async getChildren(element?: FilesNode): Promise<FilesNode[]> {
    if (!element) {
      return this.connectedSessions();
    }
    if (element.kind === 'file' || element.kind === 'message') {
      return [];
    }

    const record = this.connections.getForSession(element.sessionId);
    if (!record) {
      return [
        {
          kind: 'message',
          label: t('Session disconnected', '会话已断开'),
          description: t('Reconnect the session to browse files.', '重新连接会话以浏览文件。'),
          sessionId: element.sessionId,
        },
      ];
    }

    try {
      const sftp = await record.connection.getSftp();
      const folder = element.kind === 'session' ? element.root : element.path;
      const entries = await listRemote(sftp, folder);
      return entries
        .sort((a, b) => {
          const aDir = a.type === 'directory' ? 0 : 1;
          const bDir = b.type === 'directory' ? 0 : 1;
          if (aDir !== bDir) {
            return aDir - bDir;
          }
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        })
        .map((entry: RemoteEntry) => this.entryNode(element.sessionId, folder, entry));
    } catch (error) {
      return [
        {
          kind: 'message',
          label: t('Could not list folder', '无法列出文件夹'),
          description: error instanceof Error ? error.message : String(error),
          sessionId: element.sessionId,
        },
      ];
    }
  }

  private entryNode(sessionId: string, parentPath: string, entry: RemoteEntry): DirNode | FileNode {
    if (entry.type === 'directory') {
      return {
        kind: 'dir',
        sessionId,
        path: entry.path,
        name: entry.name,
        parentPath,
      };
    }
    return {
      kind: 'file',
      sessionId,
      path: entry.path,
      name: entry.name,
      size: entry.size,
      mtime: entry.mtime,
      parentPath,
    };
  }

  private connectedSessions(): SessionRootNode[] {
    const seen = new Set<string>();
    const roots: SessionRootNode[] = [];
    for (const record of this.connections.list()) {
      if (seen.has(record.session.id)) {
        continue;
      }
      seen.add(record.session.id);
      const root = record.connection.remoteRoot;
      if (!root) {
        continue;
      }
      roots.push({
        kind: 'session',
        sessionId: record.session.id,
        sessionName: record.session.name,
        root,
      });
    }
    return roots;
  }

  private rootNode(sessionId: string): SessionRootNode | undefined {
    return this.connectedSessions().find((node) => node.sessionId === sessionId);
  }

  /** Session used by toolbar commands that have no explicit item argument. */
  activeSessionId(): string | undefined {
    return this.connections.list()[0]?.session.id;
  }

  /** Resolve a folder that commands should act on. */
  resolveDirectory(node: FilesNode | undefined): { sessionId: string; path: string } | undefined {
    if (node && node.kind === 'session') {
      return { sessionId: node.sessionId, path: node.root };
    }
    if (node && node.kind === 'dir') {
      return { sessionId: node.sessionId, path: node.path };
    }
    if (node?.kind === 'file') {
      return { sessionId: node.sessionId, path: node.parentPath };
    }
    const sessionId = this.activeSessionId();
    if (!sessionId) {
      return undefined;
    }
    const root = this.rootNode(sessionId);
    return root ? { sessionId, path: root.root } : undefined;
  }

  resolveFile(node: FilesNode | undefined): FileNode | undefined {
    return node?.kind === 'file' ? node : undefined;
  }
}

export function remotePathFor(directory: { sessionId: string; path: string }, name: string): string {
  return joinRemote(directory.path, name);
}

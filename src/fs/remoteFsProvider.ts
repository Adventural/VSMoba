import * as vscode from 'vscode';
import type { Stats } from 'ssh2';
import {
  joinRemote,
  listRemote,
  readRemoteFile,
  removeRemote,
  renameRemote,
  statRemote,
  writeRemoteFile,
  ensureDirRemote,
  isNoSuchFile,
  isPermissionDenied,
} from '../core/sftp';
import type { ConnectionManager } from '../services/connections';

export const REMOTE_SCHEME = 'vsmoba';

export function makeRemoteUri(sessionId: string, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: sessionId, path });
}

function fileTypeOf(stats: Stats): vscode.FileType {
  if (stats.isDirectory()) {
    return vscode.FileType.Directory;
  }
  if (stats.isSymbolicLink()) {
    return vscode.FileType.SymbolicLink | vscode.FileType.File;
  }
  return vscode.FileType.File;
}

export function toFileSystemError(error: unknown, uri: vscode.Uri): Error {
  if (error instanceof vscode.FileSystemError) {
    return error;
  }
  if (isNoSuchFile(error)) {
    return vscode.FileSystemError.FileNotFound(uri);
  }
  if (isPermissionDenied(error)) {
    return vscode.FileSystemError.NoPermissions(uri);
  }
  const code = (error as { code?: number } | undefined)?.code;
  if (code === 4) {
    return vscode.FileSystemError.FileExists(uri);
  }
  const message = error instanceof Error ? error.message : String(error);
  return vscode.FileSystemError.Unavailable(message);
}

/**
 * Exposes remote files through the `vsmoba://` scheme so VS Code's editor,
 * split views, save handling and "Save As" all work on remote files.
 */
export class RemoteFileSystemProvider implements vscode.FileSystemProvider {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changeEmitter.event;

  constructor(private readonly connections: ConnectionManager) {}

  watch(): vscode.Disposable {
    // Remote folders are refreshed explicitly; there is no inotify over SFTP.
    return new vscode.Disposable(() => undefined);
  }

  private async sftpFor(uri: vscode.Uri) {
    const record = this.connections.getForSession(uri.authority);
    if (!record) {
      throw vscode.FileSystemError.Unavailable(`Session is not connected: ${uri.authority}`);
    }
    return await record.connection.getSftp();
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    try {
      const sftp = await this.sftpFor(uri);
      const stats = await statRemote(sftp, uri.path);
      return {
        type: fileTypeOf(stats),
        ctime: 0,
        mtime: (stats.mtime ?? 0) * 1000,
        size: stats.size ?? 0,
        permissions: stats.mode,
      };
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    try {
      const sftp = await this.sftpFor(uri);
      const entries = await listRemote(sftp, uri.path);
      return entries.map((entry) => [
        entry.name,
        entry.type === 'directory'
          ? vscode.FileType.Directory
          : entry.type === 'symlink'
            ? vscode.FileType.SymbolicLink | vscode.FileType.File
            : vscode.FileType.File,
      ]);
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    try {
      const sftp = await this.sftpFor(uri);
      const buffer = await readRemoteFile(sftp, uri.path);
      return new Uint8Array(buffer);
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    try {
      const sftp = await this.sftpFor(uri);
      if (!options.overwrite) {
        const exists = await statRemote(sftp, uri.path).then(
          () => true,
          (error) => {
            if (isNoSuchFile(error)) {
              return false;
            }
            throw error;
          },
        );
        if (exists) {
          throw vscode.FileSystemError.FileExists(uri);
        }
      }
      let mode = 0o644;
      try {
        mode = (await statRemote(sftp, uri.path)).mode ?? mode;
      } catch {
        // new file
      }
      await writeRemoteFile(sftp, uri.path, content, mode);
      this.changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    try {
      const sftp = await this.sftpFor(uri);
      await ensureDirRemote(sftp, uri.path);
      this.changeEmitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    try {
      const sftp = await this.sftpFor(uri);
      await removeRemote(sftp, uri.path, options.recursive);
      this.changeEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    try {
      const sftp = await this.sftpFor(oldUri);
      await renameRemote(sftp, oldUri.path, newUri.path, options.overwrite);
      this.changeEmitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
    } catch (error) {
      throw toFileSystemError(error, oldUri);
    }
  }

  /** Used by "Upload" to target a folder even if VS Code never stat'ed it. */
  async exists(uri: vscode.Uri): Promise<boolean> {
    const sftp = await this.sftpFor(uri);
    return await statRemote(sftp, uri.path).then(
      () => true,
      () => false,
    );
  }

  join(directory: vscode.Uri, name: string): vscode.Uri {
    return makeRemoteUri(directory.authority, joinRemote(directory.path, name));
  }
}

import type { FileEntry, SFTPWrapper, Stats } from 'ssh2';
import type { RemoteEntry } from './types';

function toRemoteEntry(base: string, entry: FileEntry): RemoteEntry {
  const attrs = entry.attrs as Stats;
  const type = attrs.isDirectory()
    ? 'directory'
    : attrs.isSymbolicLink()
      ? 'symlink'
      : 'file';
  return {
    name: entry.filename,
    path: joinRemote(base, entry.filename),
    type,
    size: attrs.size ?? 0,
    mtime: (attrs.mtime ?? 0) * 1000,
    mode: attrs.mode ?? 0,
  };
}

export function joinRemote(base: string, name: string): string {
  if (base === '/' || base === '') {
    return `/${name}`;
  }
  return `${base.replace(/\/+$/, '')}/${name}`;
}

export function dirnameRemote(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  if (index <= 0) {
    return '/';
  }
  return normalized.slice(0, index);
}

export function basenameRemote(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return normalized.slice(index + 1);
}

export async function statRemote(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return await new Promise<Stats>((resolve, reject) => {
    sftp.stat(path, (error, stats) => {
      if (error) {
        reject(error);
      } else {
        resolve(stats);
      }
    });
  });
}

export async function listRemote(sftp: SFTPWrapper, path: string): Promise<RemoteEntry[]> {
  const entries = await new Promise<FileEntry[]>((resolve, reject) => {
    sftp.readdir(path, (error, list) => {
      if (error) {
        reject(error);
      } else {
        resolve(list);
      }
    });
  });
  return entries
    .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
    .map((entry) => toRemoteEntry(path, entry));
}

export async function readRemoteFile(sftp: SFTPWrapper, path: string): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = sftp.createReadStream(path);
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

export async function writeRemoteFile(
  sftp: SFTPWrapper,
  path: string,
  content: Uint8Array,
  mode = 0o644,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const stream = sftp.createWriteStream(path, { flags: 'w', mode });
    stream.on('error', reject);
    stream.on('close', () => resolve());
    stream.end(Buffer.from(content));
  });
}

export async function mkdirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.mkdir(path, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export async function ensureDirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  try {
    const stats = await statRemote(sftp, path);
    if (stats.isDirectory()) {
      return;
    }
    throw new Error(`Remote path exists and is not a directory: ${path}`);
  } catch (error) {
    if (!isNoSuchFile(error)) {
      throw error;
    }
  }
  const parent = dirnameRemote(path);
  if (parent !== path) {
    await ensureDirRemote(sftp, parent);
  }
  try {
    await mkdirRemote(sftp, path);
  } catch (error) {
    // A concurrent mkdir can win the race; that is fine.
    const stats = await statRemote(sftp, path).catch(() => undefined);
    if (!stats?.isDirectory()) {
      throw error;
    }
  }
}

export async function unlinkRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.unlink(path, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export async function rmdirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.rmdir(path, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export async function removeRemote(sftp: SFTPWrapper, path: string, recursive: boolean): Promise<void> {
  const stats = await statRemote(sftp, path);
  if (stats.isDirectory()) {
    if (!recursive) {
      await rmdirRemote(sftp, path);
      return;
    }
    const entries = await listRemote(sftp, path);
    for (const entry of entries) {
      await removeRemote(sftp, entry.path, true);
    }
    await rmdirRemote(sftp, path);
    return;
  }
  await unlinkRemote(sftp, path);
}

export async function renameRemote(
  sftp: SFTPWrapper,
  from: string,
  to: string,
  overwrite: boolean,
): Promise<void> {
  if (!overwrite) {
    try {
      await statRemote(sftp, to);
      const error = new Error(`Remote path already exists: ${to}`) as Error & { code: number };
      error.code = 4;
      throw error;
    } catch (error) {
      if (!isNoSuchFile(error)) {
        throw error;
      }
    }
  }
  await new Promise<void>((resolve, reject) => {
    sftp.rename(from, to, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export function isNoSuchFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 2;
}

export function isPermissionDenied(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 3;
}

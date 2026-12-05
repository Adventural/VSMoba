import {
  promises as fs,
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Server } from 'ssh2';
// Internal SFTP protocol helpers, used only by the test double.
// eslint-disable-next-line import/no-unresolved
import { OPEN_MODE, STATUS_CODE, Stats } from 'ssh2/lib/protocol/SFTP.js';

export interface MockServerOptions {
  username?: string;
  password?: string;
  root?: string;
  port?: number;
  /** Accept any public key (used by the UI demo, which connects with a key). */
  acceptAnyPublicKey?: boolean;
  /** Run the shell behind a real pty via `script` so the terminal looks alive. */
  interactivePty?: boolean;
  /** Keep a caller-provided root directory when the server closes. */
  keepRoot?: boolean;
  /** PEM encoded host key. A temporary key is generated when omitted. */
  hostKey?: string;
  /** Value reported as $HOME. Defaults to the mock root. */
  homeDir?: string;
}

export interface MockSshServer {
  port: number;
  root: string;
  close(): Promise<void>;
}

interface Handle {
  kind: 'file' | 'dir';
  fd?: number;
  localPath: string;
  entries?: { name: string; stats: Stats }[];
  readIndex?: number;
}

/**
 * A tiny in-process SSH/SFTP server used by the integration tests.
 * Remote paths are mapped onto a temporary directory.
 */
export async function startMockSshServer(options: MockServerOptions = {}): Promise<MockSshServer> {
  const root = options.root ?? (await fs.mkdtemp(path.join(tmpdir(), 'vsmoba-mock-')));
  const ownsRoot = options.root === undefined;
  const homeDir = options.homeDir ?? root;
  const username = options.username ?? 'tester';
  const password = options.password ?? 's3cret';

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const hostKeys = [options.hostKey ?? privateKey];

  const localPathOf = (remotePath: string): string => {
    const cleaned = remotePath.replace(/^~(?=$|\/)/, '').replace(/^\/+/, '');
    const resolved = path.resolve(root, cleaned);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw Object.assign(new Error('Path escapes the mock root'), { code: 3 });
    }
    return resolved;
  };

  const toVirtualPath = (localPath: string): string => {
    const relative = path.relative(root, localPath).split(path.sep).join('/');
    return relative ? `/${relative}` : '/';
  };

  const server = new Server({ hostKeys }, (client: any) => {
    client.on('error', () => undefined);
    client.on('authentication', (ctx: any) => {
      if (ctx.method === 'password' && ctx.username === username && ctx.password === password) {
        ctx.accept();
        return;
      }
      if (ctx.method === 'publickey' && options.acceptAnyPublicKey) {
        ctx.accept();
        return;
      }
      if (ctx.method === 'none') {
        ctx.reject(['password']);
        return;
      }
      ctx.reject(['password']);
    });

    client.on('ready', () => {
      client.on('session', (accept: any) => {
        const session = accept();

        session.on('pty', (acceptPty: any) => {
          acceptPty?.();
        });

        session.on('shell', (acceptShell: any) => {
          const stream = acceptShell();
          if (options.interactivePty) {
            runDemoShell(stream);
            return;
          }
          const shell = spawn('bash', ['--noprofile', '--norc'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, HOME: homeDir, PS1: '' },
          });
          shell.stdout.on('data', (chunk: Buffer) => stream.write(chunk));
          shell.stderr.on('data', (chunk: Buffer) => stream.write(chunk));
          stream.on('data', (chunk: Buffer) => shell.stdin.write(chunk));
          stream.on('close', () => shell.kill());
          shell.on('exit', (code: number | null) => {
            stream.exit(code ?? 0);
            stream.end();
          });
        });

        session.on('exec', (acceptExec: any, _reject: any, info: { command: string }) => {
          const stream = acceptExec();
          const child = spawn('/bin/sh', ['-c', info.command], {
            env: { ...process.env, HOME: homeDir },
          });
          child.stdout.on('data', (chunk: Buffer) => stream.write(chunk));
          child.stderr.on('data', (chunk: Buffer) => stream.write(chunk));
          child.on('exit', (code: number | null) => {
            stream.exit(code ?? 0);
            stream.end();
          });
        });

        session.on('sftp', (acceptSftp: any) => {
          const sftp = acceptSftp();
          attachSftp(sftp);
        });
      });
    });
  });

  function runDemoShell(stream: any): void {
    let cwd = '/';
    let buffer = '';
    const prompt = (): void => {
      stream.write(`\x1b[32mtester@vsmoba\x1b[0m:\x1b[34m${cwd}\x1b[0m$ `);
    };
    const writeLine = (text: string): void => {
      stream.write(`${text}\r\n`);
    };
    const execute = (line: string): void => {
      const [command, ...rest] = line.split(/\s+/);
      const argument = rest.join(' ');
      switch (command) {
        case '':
          break;
        case 'ls': {
          try {
            const entries = readdirSync(localPathOf(cwd)).sort();
            writeLine(entries.map((name) => (statSync(localPathOf(`${cwd === '/' ? '' : cwd}/${name}`)).isDirectory() ? `${name}/` : name)).join('  '));
          } catch (error) {
            writeLine(String(error));
          }
          break;
        }
        case 'pwd':
          writeLine(cwd);
          break;
        case 'whoami':
          writeLine('tester');
          break;
        case 'echo':
          writeLine(argument);
          break;
        case 'cd': {
          const target = argument || '/';
          const next = target.startsWith('/') ? target : `${cwd === '/' ? '' : cwd}/${target}`;
          try {
            if (statSync(localPathOf(next)).isDirectory()) {
              cwd = toVirtualPath(localPathOf(next)) || '/';
            } else {
              writeLine(`cd: not a directory: ${target}`);
            }
          } catch {
            writeLine(`cd: no such file or directory: ${target}`);
          }
          break;
        }
        case 'cat': {
          try {
            const content = readFileSync(localPathOf(argument), 'utf8');
            stream.write(content.replace(/\n/g, '\r\n'));
            if (!content.endsWith('\n')) {
              stream.write('\r\n');
            }
          } catch {
            writeLine(`cat: ${argument}: No such file or directory`);
          }
          break;
        }
        case 'uname':
          writeLine('Linux vsmoba 6.1.0-vsmoba #1 SMP arm64 GNU/Linux');
          break;
        case 'exit':
          stream.exit(0);
          stream.end();
          return;
        default:
          writeLine(`bash: ${command}: command not found`);
      }
      prompt();
    };

    stream.write('Last login: Thu Dec  4 21:00:00 2026 from 127.0.0.1\r\n');
    prompt();
    stream.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          const line = buffer;
          buffer = '';
          stream.write('\r\n');
          execute(line);
        } else if (char === '\x7f') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            stream.write('\b \b');
          }
        } else if (char === '\x03') {
          buffer = '';
          stream.write('^C\r\n');
          prompt();
        } else if (char >= ' ') {
          buffer += char;
          stream.write(char);
        }
      }
    });
  }

  function attachSftp(sftp: any): void {
    const handles = new Map<string, Handle>();
    let nextHandle = 1;

    const createHandle = (handle: Handle): Buffer => {
      const id = `h${nextHandle++}`;
      handles.set(id, handle);
      return Buffer.from(id);
    };

    const lookup = (handle: Buffer): Handle | undefined => handles.get(handle.toString());

    const fail = (id: number, error: NodeJS.ErrnoException): void => {
      const code =
        error.code === 'ENOENT'
          ? STATUS_CODE.NO_SUCH_FILE
          : error.code === 'EACCES' || error.code === 'EPERM'
            ? STATUS_CODE.PERMISSION_DENIED
            : STATUS_CODE.FAILURE;
      sftp.status(id, code, error.message);
    };

    const toSftpStats = (stats: {
      mode: number;
      size: number;
      uid: number;
      gid: number;
      atimeMs: number;
      mtimeMs: number;
    }): Stats =>
      new Stats({
        mode: stats.mode,
        size: stats.size,
        uid: stats.uid,
        gid: stats.gid,
        atime: Math.floor(stats.atimeMs / 1000),
        mtime: Math.floor(stats.mtimeMs / 1000),
      });

    sftp.on('REALPATH', (id: number, remotePath: string) => {
      try {
        if (remotePath === '~' || remotePath === '.') {
          sftp.name(id, { filename: '/' });
          return;
        }
        const local = localPathOf(remotePath);
        sftp.name(id, { filename: toVirtualPath(local) });
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('STAT', (id: number, remotePath: string) => {
      try {
        sftp.attrs(id, toSftpStats(statSync(localPathOf(remotePath))));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('LSTAT', (id: number, remotePath: string) => {
      try {
        sftp.attrs(id, toSftpStats(lstatSync(localPathOf(remotePath))));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('FSTAT', (id: number, handle: Buffer) => {
      const entry = lookup(handle);
      if (!entry?.fd) {
        fail(id, Object.assign(new Error('Bad handle'), { code: 'EBADF' }));
        return;
      }
      try {
        sftp.attrs(id, toSftpStats(fstatSync(entry.fd)));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('OPENDIR', (id: number, remotePath: string) => {
      try {
        const local = localPathOf(remotePath);
        const entries = [
          { name: '.', local, stats: toSftpStats(statSync(local)) },
          { name: '..', local: path.dirname(local), stats: toSftpStats(statSync(path.dirname(local))) },
          ...readdirSync(local)
            .map((name: string) => {
              const child = path.join(local, name);
              return { name, local: child, stats: toSftpStats(statSync(child)) };
            }),
        ].map((entry: { name: string; stats: Stats }) => ({ name: entry.name, stats: entry.stats }));
        sftp.handle(id, createHandle({ kind: 'dir', localPath: local, entries, readIndex: 0 }));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('READDIR', (id: number, handle: Buffer) => {
      const entry = lookup(handle);
      if (!entry || entry.kind !== 'dir' || !entry.entries) {
        fail(id, Object.assign(new Error('Bad directory handle'), { code: 'EBADF' }));
        return;
      }
      if ((entry.readIndex ?? 0) >= entry.entries.length) {
        sftp.status(id, STATUS_CODE.EOF);
        return;
      }
      sftp.name(
        id,
        entry.entries.slice(entry.readIndex).map((child) => ({
          filename: child.name,
          longname: child.name,
          attrs: child.stats,
        })),
      );
      entry.readIndex = entry.entries.length;
    });

    sftp.on('OPEN', (id: number, remotePath: string, pflags: number, attrs: { mode?: number }) => {
      try {
        const local = localPathOf(remotePath);
        let flags = 'r';
        const wantsWrite = (pflags & OPEN_MODE.WRITE) !== 0 || (pflags & OPEN_MODE.APPEND) !== 0;
        const wantsCreate = (pflags & OPEN_MODE.CREAT) !== 0;
        const wantsTrunc = (pflags & OPEN_MODE.TRUNC) !== 0;
        if (wantsWrite && wantsCreate && wantsTrunc) {
          flags = 'w+';
        } else if (wantsWrite && wantsCreate) {
          flags = 'a+';
        } else if (wantsWrite) {
          flags = 'r+';
        }
        const fd = openSync(local, flags, attrs?.mode ?? 0o644);
        sftp.handle(id, createHandle({ kind: 'file', fd, localPath: local }));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('READ', (id: number, handle: Buffer, offset: number, length: number) => {
      const entry = lookup(handle);
      if (!entry || entry.fd === undefined) {
        fail(id, Object.assign(new Error('Bad handle'), { code: 'EBADF' }));
        return;
      }
      try {
        const buffer = Buffer.alloc(length);
        const bytes = readSync(entry.fd, buffer, 0, length, offset);
        if (bytes <= 0) {
          sftp.status(id, STATUS_CODE.EOF);
          return;
        }
        sftp.data(id, buffer.subarray(0, bytes));
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('WRITE', (id: number, handle: Buffer, offset: number, data: Buffer) => {
      const entry = lookup(handle);
      if (!entry || entry.fd === undefined) {
        fail(id, Object.assign(new Error('Bad handle'), { code: 'EBADF' }));
        return;
      }
      try {
        writeSync(entry.fd, data, 0, data.length, offset);
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('CLOSE', (id: number, handle: Buffer) => {
      const key = handle.toString();
      const entry = handles.get(key);
      handles.delete(key);
      if (entry?.fd !== undefined) {
        try {
          closeSync(entry.fd);
        } catch {
          // ignore
        }
      }
      sftp.status(id, STATUS_CODE.OK);
    });

    sftp.on('REMOVE', (id: number, remotePath: string) => {
      try {
        unlinkSync(localPathOf(remotePath));
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('MKDIR', (id: number, remotePath: string, attrs?: { mode?: number }) => {
      try {
        mkdirSync(localPathOf(remotePath), { mode: attrs?.mode ?? 0o755 });
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('RMDIR', (id: number, remotePath: string) => {
      try {
        rmdirSync(localPathOf(remotePath));
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('RENAME', (id: number, from: string, to: string) => {
      try {
        renameSync(localPathOf(from), localPathOf(to));
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('SETSTAT', (id: number, remotePath: string, attrs: { mode?: number; size?: number }) => {
      try {
        const local = localPathOf(remotePath);
        if (attrs?.mode !== undefined) {
          chmodSync(local, attrs.mode);
        }
        if (attrs?.size !== undefined) {
          truncateSync(local, attrs.size);
        }
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });

    sftp.on('FSETSTAT', (id: number, handle: Buffer, attrs: { mode?: number; size?: number }) => {
      const entry = lookup(handle);
      if (!entry?.fd) {
        fail(id, Object.assign(new Error('Bad handle'), { code: 'EBADF' }));
        return;
      }
      try {
        if (attrs?.mode !== undefined) {
          chmodSync(entry.localPath, attrs.mode);
        }
        if (attrs?.size !== undefined) {
          truncateSync(entry.localPath, attrs.size);
        }
        sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error as NodeJS.ErrnoException);
      }
    });
  }

  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    root,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (ownsRoot && !options.keepRoot) {
        await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

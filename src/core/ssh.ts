import { EventEmitter } from 'node:events';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { fingerprintHostKey } from './hostKeys';
import type { HostKeyObservation, SessionConfig, SshCredentials, SshOptions } from './types';

export class SshConnection {
  private client: Client | null = null;
  private sftpPromise: Promise<SFTPWrapper> | null = null;
  private closed = false;
  private closeEmitted = false;
  private readonly events = new EventEmitter();

  /** The host key presented during the most recent connection attempt. */
  lastHostKey: HostKeyObservation | undefined;
  /** Resolved absolute root folder for the file browser. */
  remoteRoot: string | undefined;

  constructor(
    readonly id: string,
    readonly session: SessionConfig,
    private readonly options: SshOptions,
  ) {
    this.events.setMaxListeners(50);
  }

  get isConnected(): boolean {
    return this.client !== null && !this.closed;
  }

  onDidClose(handler: () => void): () => void {
    this.events.on('close', handler);
    return () => this.events.off('close', handler);
  }

  onDidError(handler: (error: Error) => void): () => void {
    this.events.on('error', handler);
    return () => this.events.off('error', handler);
  }

  private emitClose(): void {
    if (this.closeEmitted) {
      return;
    }
    this.closeEmitted = true;
    this.closed = true;
    this.events.emit('close');
  }

  private emitError(error: Error): void {
    if (this.events.listenerCount('error') > 0) {
      this.events.emit('error', error);
    }
  }

  /**
   * Connect to the remote host. `verifyHostKey` is synchronous by design: ssh2
   * answers the host key check in-band. The caller can inspect `lastHostKey`
   * after a failure and re-connect once the user trusts the key.
   */
  async connect(
    credentials: SshCredentials,
    verifyHostKey: (key: Buffer) => boolean,
  ): Promise<void> {
    if (this.client) {
      throw new Error('Connection is already open');
    }

    const client = new Client();
    const config: ConnectConfig = {
      host: this.session.host,
      port: this.session.port,
      username: this.session.username,
      readyTimeout: this.options.connectTimeout,
      tryKeyboard: true,
      hostVerifier: (key: Buffer) => {
        this.lastHostKey = { key, fingerprint: fingerprintHostKey(key) };
        return verifyHostKey(key);
      },
      ...(credentials.password !== undefined ? { password: credentials.password } : {}),
      ...(credentials.privateKey !== undefined ? { privateKey: credentials.privateKey } : {}),
      ...(credentials.passphrase !== undefined ? { passphrase: credentials.passphrase } : {}),
      ...(credentials.agent !== undefined ? { agent: credentials.agent } : {}),
      ...(this.options.keepaliveInterval > 0
        ? { keepaliveInterval: this.options.keepaliveInterval }
        : {}),
    };

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const handleError = (error: Error): void => {
        if (!settled) {
          settled = true;
          client.removeListener('ready', handleReady);
          reject(error);
          return;
        }
        this.emitError(error);
      };
      const handleReady = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        client.removeListener('ready', handleReady);
        resolve();
      };
      const handleClose = (): void => {
        this.client = null;
        this.sftpPromise = null;
        this.emitClose();
      };

      client.on('error', handleError);
      client.once('ready', handleReady);
      client.on('close', handleClose);
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        if (credentials.password === undefined) {
          finish([]);
          return;
        }
        finish(prompts.map(() => credentials.password as string));
      });

      try {
        client.connect(config);
      } catch (error) {
        handleError(error as Error);
      }
    });

    this.client = client;
  }

  private requireClient(): Client {
    if (!this.client || this.closed) {
      throw new Error('SSH connection is not open');
    }
    return this.client;
  }

  async openShell(dimensions: { cols: number; rows: number }): Promise<ClientChannel> {
    const client = this.requireClient();
    return await new Promise<ClientChannel>((resolve, reject) => {
      client.shell(
        {
          term: 'xterm-256color',
          cols: Math.max(1, dimensions.cols),
          rows: Math.max(1, dimensions.rows),
          width: 0,
          height: 0,
        },
        (error, channel) => {
          if (error) {
            reject(error);
          } else {
            resolve(channel);
          }
        },
      );
    });
  }

  async getSftp(): Promise<SFTPWrapper> {
    if (this.sftpPromise) {
      return this.sftpPromise;
    }
    const promise = new Promise<SFTPWrapper>((resolve, reject) => {
      this.requireClient().sftp((error, sftp) => {
        if (error) {
          this.sftpPromise = null;
          reject(error);
          return;
        }
        sftp.once('close', () => {
          this.sftpPromise = null;
        });
        resolve(sftp);
      });
    });
    this.sftpPromise = promise;
    return promise;
  }

  async exec(command: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const client = this.requireClient();
    return await new Promise((resolve, reject) => {
      client.exec(command, (error, channel) => {
        if (error) {
          reject(error);
          return;
        }
        let stdout = '';
        let stderr = '';
        channel.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        channel.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        channel.on('close', (code: number | null) => {
          resolve({ stdout, stderr, code: code ?? null });
        });
      });
    });
  }

  /** Resolve the session's remote root to an absolute path (`~` supported). */
  async resolveRoot(remoteRoot: string): Promise<string> {
    const raw = remoteRoot.trim() || '.';
    if (raw === '~' || raw.startsWith('~/')) {
      const { stdout } = await this.exec('printf %s "$HOME"');
      const home = stdout.trim();
      const suffix = raw.slice(1);
      return home ? `${home}${suffix}` : '/';
    }
    const sftp = await this.getSftp();
    return await new Promise<string>((resolve, reject) => {
      sftp.realpath(raw, (error, absolute) => {
        if (error) {
          reject(error);
        } else {
          resolve(absolute);
        }
      });
    });
  }

  dispose(): void {
    const client = this.client;
    this.client = null;
    this.sftpPromise = null;
    if (client) {
      try {
        client.end();
      } catch {
        // already gone
      }
    }
    this.emitClose();
  }
}

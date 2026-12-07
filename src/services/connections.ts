import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { fingerprintHostKey, HostKeyStore, type KnownHostRecord } from '../core/hostKeys';
import { expandHomePath } from '../core/sshConfig';
import { SshConnection } from '../core/ssh';
import type { HostKeyObservation, SessionConfig, SshCredentials, SshOptions } from '../core/types';
import { t } from '../i18n';
import { errorMessage, isPassphraseError, UserCancelledError } from '../util/errors';

export interface ConnectionRecord {
  id: string;
  session: SessionConfig;
  connection: SshConnection;
  openedAt: number;
}

/**
 * Owns live SSH connections. A session may have more than one connection
 * ("Duplicate Session"), in which case the newest one is used for the file
 * browser.
 */
export class ConnectionManager implements vscode.Disposable {
  private readonly records = new Map<string, ConnectionRecord>();
  private readonly closeHandlers = new Map<string, () => void>();
  private counter = 0;
  private disposed = false;

  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  constructor(
    private readonly hostKeys: HostKeyStore,
    private readonly output: vscode.OutputChannel,
  ) {}


  list(): ConnectionRecord[] {
    return [...this.records.values()].sort((a, b) => b.openedAt - a.openedAt);
  }

  getForSession(sessionId: string): ConnectionRecord | undefined {
    return this.list().find((record) => record.session.id === sessionId);
  }

  hasSession(sessionId: string): boolean {
    return this.getForSession(sessionId) !== undefined;
  }

  count(): number {
    return this.records.size;
  }

  async connect(
    session: SessionConfig,
    options: { forceNew?: boolean } = {},
  ): Promise<ConnectionRecord> {
    if (!options.forceNew) {
      const existing = this.getForSession(session.id);
      if (existing?.connection.isConnected) {
        return existing;
      }
    }

    const keyAttempts = await this.keyAttempts(session);
    for (const credentials of keyAttempts) {
      try {
        return await this.openConnection(session, credentials, true);
      } catch (error) {
        if (error instanceof UserCancelledError) {
          throw error;
        }
        if (!isAuthenticationFailure(error)) {
          throw error;
        }
        const label = credentials.agent ? 'ssh-agent' : 'private key';
        this.output.appendLine(`[${session.name}] ${label} authentication failed, trying next method`);
      }
    }

    if (session.authMethod === 'privateKey') {
      throw new Error(
        keyAttempts.length === 0
          ? 'No private key is available for this session.'
          : 'Private key authentication failed.',
      );
    }

    const password = await vscode.window.showInputBox({
      title: t(`Connect to ${session.name}`, `连接到 ${session.name}`),
      prompt: t(
        `Password for ${session.username}@${session.host}`,
        `${session.username}@${session.host} 的密码`,
      ),
      password: true,
      ignoreFocusOut: true,
    });
    if (password === undefined) {
      throw new UserCancelledError();
    }
    return await this.openConnection(session, { password }, false);
  }

  /**
   * Public-key/agent attempts. Explicit IdentityFile / `ssh -i` wins, then
   * ssh-agent, then the usual default keys under ~/.ssh.
   */
  private async agentHasKeys(): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      try {
        execFile('ssh-add', ['-l'], { timeout: 1500 }, (error) => {
          resolve(!error);
        });
      } catch {
        resolve(false);
      }
    });
  }

  private async keyAttempts(session: SessionConfig): Promise<SshCredentials[]> {
    const attempts: SshCredentials[] = [];
    const seen = new Set<string>();
    const addKey = async (keyPath: string, required: boolean): Promise<void> => {
      if (seen.has(keyPath)) {
        return;
      }
      seen.add(keyPath);
      try {
        const privateKey = await fs.readFile(keyPath);
        attempts.push({ privateKey });
      } catch {
        if (required) {
          throw new Error(`Cannot read private key: ${keyPath}`);
        }
      }
    };

    if (session.privateKeyPath) {
      await addKey(expandHomePath(session.privateKeyPath, homedir()), true);
    }

    const agent = process.env.SSH_AUTH_SOCK;
    if (agent && (await this.agentHasKeys())) {
      attempts.push({ agent });
    }

    for (const name of ['id_ed25519', 'id_rsa', 'id_ecdsa', 'id_dsa']) {
      await addKey(path.join(homedir(), '.ssh', name), false);
    }
    return attempts;
  }

  private sshOptions(): SshOptions {
    const config = vscode.workspace.getConfiguration('vsmoba');
    return {
      connectTimeout: Math.max(1000, config.get<number>('ssh.connectTimeout', 15000)),
      keepaliveInterval: Math.max(0, config.get<number>('ssh.keepaliveInterval', 15000)),
    };
  }

  private async openConnection(
    session: SessionConfig,
    initialCredentials: SshCredentials,
    keyBased: boolean,
  ): Promise<ConnectionRecord> {
    let credentials = initialCredentials;
    let known: KnownHostRecord | undefined = this.hostKeys.get(session.host, session.port);

    for (let attempt = 0; attempt < 4; attempt++) {
      const connection = new SshConnection(`vsmoba-${++this.counter}`, session, this.sshOptions());
      let verifyCalled = false;
      let verifyOk = true;
      let observed: HostKeyObservation | undefined;

      try {
        await connection.connect(credentials, (key) => {
          verifyCalled = true;
          observed = { key, fingerprint: fingerprintHostKey(key) };
          verifyOk = known !== undefined && known.fingerprint === observed.fingerprint;
          return verifyOk;
        });
      } catch (error) {
        const message = errorMessage(error);

        if (verifyCalled && !verifyOk && observed) {
          const trusted = await this.askTrustHost(session, observed, known);
          connection.dispose();
          if (!trusted) {
            throw new UserCancelledError();
          }
          await this.hostKeys.trust(session.host, session.port, observed.key, observed.fingerprint);
          known = {
            fingerprint: observed.fingerprint,
            key: observed.key.toString('base64'),
            firstSeen: Date.now(),
          };
          continue;
        }

        if (
          keyBased &&
          credentials.privateKey !== undefined &&
          credentials.passphrase === undefined &&
          isPassphraseError(message)
        ) {
          connection.dispose();
          const passphrase = await vscode.window.showInputBox({
            title: t(`Unlock private key for ${session.name}`, `解锁 ${session.name} 的私钥`),
            prompt: t('Passphrase for the private key', '私钥口令'),
            password: true,
            ignoreFocusOut: true,
          });
          if (passphrase === undefined) {
            throw new UserCancelledError();
          }
          credentials = { ...credentials, passphrase };
          continue;
        }

        connection.dispose();
        this.output.appendLine(`[${session.name}] connection failed: ${message}`);
        throw error;
      }

      try {
        connection.remoteRoot = await connection.resolveRoot(session.remoteRoot);
      } catch (error) {
        this.output.appendLine(
          `[${session.name}] could not resolve remote root "${session.remoteRoot}": ${errorMessage(error)}`,
        );
        connection.remoteRoot = session.remoteRoot === '~' ? '/' : session.remoteRoot;
      }

      const record: ConnectionRecord = {
        id: connection.id,
        session,
        connection,
        openedAt: Date.now(),
      };
      this.records.set(record.id, record);
      this.closeHandlers.set(
        record.id,
        connection.onDidClose(() => this.handleClose(record.id)),
      );
      connection.onDidError((error) => {
        this.output.appendLine(`[${session.name}] ${errorMessage(error)}`);
      });
      this.changeEmitter.fire();
      this.output.appendLine(
        `Connected to ${session.username}@${session.host}:${session.port} (${session.name})`,
      );
      return record;
    }

    throw new Error('Could not establish the SSH connection.');
  }

  private async askTrustHost(
    session: SessionConfig,
    observed: HostKeyObservation,
    known: KnownHostRecord | undefined,
  ): Promise<boolean> {
    if (!known) {
      const choice = await vscode.window.showWarningMessage(
        t(`The authenticity of ${session.host}:${session.port} can't be established.`, `无法确认 ${session.host}:${session.port} 的真实性。`),
        {
          modal: true,
          detail: t(`Host key fingerprint is ${observed.fingerprint}.\n\nContinue only if you trust this host.`, `主机密钥指纹：${observed.fingerprint}\n\n仅在信任此主机时继续。`),
        },
        t('Trust and Connect', '信任并连接'),
      );
      return choice === t('Trust and Connect', '信任并连接');
    }
    if (known.fingerprint === observed.fingerprint) {
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      t(`WARNING: the host key for ${session.host}:${session.port} has changed.`, `警告：${session.host}:${session.port} 的主机密钥已改变。`),
      {
        modal: true,
        detail: t(
          `Previously trusted: ${known.fingerprint}\nPresented now:     ${observed.fingerprint}\n\nThis could indicate a man-in-the-middle attack. Replace the stored key only if you are sure.`,
          `之前信任的指纹：${known.fingerprint}\n当前提供的指纹：${observed.fingerprint}\n\n这可能意味着中间人攻击。只有在确认无误时才替换已保存的密钥。`,
        ),
      },
      t('Replace Key and Connect', '替换密钥并连接'),
    );
    return choice === t('Replace Key and Connect', '替换密钥并连接');
  }

  disconnectSession(sessionId: string): void {
    for (const record of this.list()) {
      if (record.session.id === sessionId) {
        record.connection.dispose();
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const record of this.list()) {
      record.connection.dispose();
    }
    this.records.clear();
    this.closeHandlers.clear();
    this.changeEmitter.dispose();
  }

  private handleClose(recordId: string): void {
    const record = this.records.get(recordId);
    if (!record) {
      return;
    }
    this.closeHandlers.get(recordId)?.();
    this.closeHandlers.delete(recordId);
    this.records.delete(recordId);
    this.output.appendLine(
      `Disconnected from ${record.session.username}@${record.session.host} (${record.session.name})`,
    );
    this.changeEmitter.fire();
  }
}


function isAuthenticationFailure(error: unknown): boolean {
  const level = (error as { level?: string } | undefined)?.level;
  if (level === 'client-authentication') {
    return true;
  }
  return /authentication methods failed|authentication failed|publickey/i.test(errorMessage(error));
}

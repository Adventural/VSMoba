import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AuthMethod, SessionConfig, SessionDraft, SessionKind } from '../core/types';

const STORE_VERSION = 1;
const STORE_DIR = path.join('.vscode', 'vsmoba');
const STORE_FILE = 'sessions.json';

interface StoreFile {
  version: number;
  sessions: SessionConfig[];
}

function emptyStore(): StoreFile {
  return { version: STORE_VERSION, sessions: [] };
}

function normalizeDraft(draft: SessionDraft): SessionDraft & { kind: SessionKind } {
  const kind: SessionKind = draft.kind === 'local' ? 'local' : 'ssh';
  const host = draft.host.trim();
  const username = draft.username.trim();
  const baseName = kind === 'local' ? '本机终端' : `${username || 'user'}@${host || 'host'}`;
  const name = draft.name.trim() || baseName;
  const remoteRoot = draft.remoteRoot.trim() || (kind === 'local' ? '' : '~');
  const authMethod: AuthMethod =
    draft.authMethod === 'privateKey' ? 'privateKey' : draft.authMethod === 'auto' ? 'auto' : 'password';
  return {
    kind,
    name,
    host,
    port: Number.isFinite(draft.port) ? Math.min(65535, Math.max(1, Math.trunc(draft.port))) : 22,
    username,
    authMethod,
    privateKeyPath: draft.privateKeyPath?.trim() || undefined,
    remoteRoot,
  };
}

/**
 * Session *configuration* lives in `<workspace>/.vscode/vsmoba/sessions.json`.
 * Passwords and passphrases are never stored; the connection layer asks for
 * them on every connection.
 */
export class SessionStore {
  private data: StoreFile = emptyStore();
  private filePath: string | undefined;
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  get storagePath(): string | undefined {
    return this.filePath;
  }

  get isWorkspaceScoped(): boolean {
    return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  async initialize(): Promise<void> {
    await this.reload();
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.reload();
      }),
    );
  }

  async reload(): Promise<void> {
    this.filePath = this.resolveStoragePath();
    if (!this.filePath) {
      this.data = emptyStore();
      this.changeEmitter.fire();
      return;
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      this.data = {
        version: STORE_VERSION,
        sessions: Array.isArray(parsed.sessions)
          ? parsed.sessions
              .map(normalizeLoadedSession)
              .filter((session): session is SessionConfig => session !== undefined)
          : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        void vscode.window.showWarningMessage(
          `VSMoba: 无法读取 ${this.filePath}（${(error as Error).message}），本次以空会话列表启动。`,
        );
      }
      this.data = emptyStore();
    }
    this.changeEmitter.fire();
  }

  list(): SessionConfig[] {
    return [...this.data.sessions].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
  }

  get(id: string): SessionConfig | undefined {
    return this.data.sessions.find((session) => session.id === id);
  }

  find(host: string, port: number, username: string): SessionConfig | undefined {
    return this.data.sessions.find(
      (session) =>
        session.host.toLowerCase() === host.toLowerCase() &&
        session.port === port &&
        session.username === username,
    );
  }

  async add(draft: SessionDraft): Promise<SessionConfig> {
    const normalized = normalizeDraft(draft);
    this.validate(normalized);
    const now = Date.now();
    const session: SessionConfig = {
      ...normalized,
      kind: normalized.kind,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    this.data.sessions = [...this.data.sessions, session];
    await this.persist();
    return session;
  }

  async update(id: string, draft: SessionDraft): Promise<SessionConfig> {
    const index = this.data.sessions.findIndex((session) => session.id === id);
    if (index < 0) {
      throw new Error('Session not found');
    }
    const normalized = normalizeDraft(draft);
    this.validate(normalized);
    const updated: SessionConfig = {
      ...this.data.sessions[index],
      ...normalized,
      updatedAt: Date.now(),
    };
    this.data.sessions[index] = updated;
    await this.persist();
    return updated;
  }

  async duplicate(id: string): Promise<SessionConfig> {
    const source = this.get(id);
    if (!source) {
      throw new Error('Session not found');
    }
    const now = Date.now();
    const copy: SessionConfig = {
      ...source,
      id: randomUUID(),
      name: `${source.name} (copy)`,
      createdAt: now,
      updatedAt: now,
    };
    this.data.sessions = [...this.data.sessions, copy];
    await this.persist();
    return copy;
  }

  async remove(id: string): Promise<void> {
    this.data.sessions = this.data.sessions.filter((session) => session.id !== id);
    await this.persist();
  }

  private validate(draft: SessionDraft): void {
    if (draft.kind === 'local') {
      if (!draft.name) {
        throw new Error('Name is required');
      }
      return;
    }
    if (!draft.host) {
      throw new Error('Host is required');
    }
    if (!draft.username) {
      throw new Error('Username is required');
    }
  }

  private resolveStoragePath(): string | undefined {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (root) {
      return path.join(root, STORE_DIR, STORE_FILE);
    }
    return path.join(this.context.globalStorageUri.fsPath, 'vsmoba', STORE_FILE);
  }

  private async persist(): Promise<void> {
    if (!this.filePath) {
      return;
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: StoreFile = {
      version: STORE_VERSION,
      sessions: this.data.sessions,
    };
    const temporary = `${this.filePath}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8' });
    await fs.chmod(temporary, 0o600).catch(() => undefined);
    await fs.rename(temporary, this.filePath);
    this.changeEmitter.fire();
  }
}

function normalizeLoadedSession(value: unknown): SessionConfig | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Partial<SessionConfig>;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') {
    return undefined;
  }
  return {
    id: raw.id,
    kind: raw.kind === 'local' ? 'local' : 'ssh',
    name: raw.name,
    host: typeof raw.host === 'string' ? raw.host : '',
    port: typeof raw.port === 'number' ? raw.port : 22,
    username: typeof raw.username === 'string' ? raw.username : '',
    authMethod:
      raw.authMethod === 'privateKey' ? 'privateKey' : raw.authMethod === 'auto' ? 'auto' : 'password',
    privateKeyPath: typeof raw.privateKeyPath === 'string' ? raw.privateKeyPath : undefined,
    remoteRoot: typeof raw.remoteRoot === 'string' ? raw.remoteRoot : '~',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

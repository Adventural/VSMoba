export type AuthMethod = 'auto' | 'password' | 'privateKey';
export type SessionKind = 'ssh' | 'local';

export interface SessionConfig {
  /** Stable identifier, also used as the SFTP URI authority. */
  id: string;
  kind: SessionKind;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath?: string;
  /** Remote folder used as the default root for files and terminals. `~` means the login home. */
  remoteRoot: string;
  createdAt: number;
  updatedAt: number;
}

export type SessionDraft = Omit<SessionConfig, 'id' | 'createdAt' | 'updatedAt' | 'kind'> & {
  kind?: SessionKind;
};

export interface SshCredentials {
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  agent?: string;
}

export interface SshOptions {
  connectTimeout: number;
  keepaliveInterval: number;
}

export interface HostKeyObservation {
  key: Buffer;
  fingerprint: string;
}

export interface RemoteEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
  mtime: number;
  mode: number;
}

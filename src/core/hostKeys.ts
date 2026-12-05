import { createHash } from 'node:crypto';
import type { Memento } from 'vscode';

export const KNOWN_HOSTS_KEY = 'vsmoba.knownHosts';

export interface KnownHostRecord {
  fingerprint: string;
  /** Base64 encoded raw host key, kept so we can show it again later. */
  key: string;
  firstSeen: number;
}

export type KnownHostMap = Record<string, KnownHostRecord>;

/** OpenSSH-style SHA256 fingerprint, e.g. `SHA256:AbC123...` (no padding). */
export function fingerprintHostKey(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function hostKeyId(host: string, port: number): string {
  return `${host}:${port}`;
}

export class HostKeyStore {
  constructor(private readonly state: Memento) {}

  private all(): KnownHostMap {
    return this.state.get<KnownHostMap>(KNOWN_HOSTS_KEY, {});
  }

  get(host: string, port: number): KnownHostRecord | undefined {
    return this.all()[hostKeyId(host, port)];
  }

  async trust(host: string, port: number, key: Buffer, fingerprint: string): Promise<void> {
    const all = { ...this.all() };
    const id = hostKeyId(host, port);
    all[id] = {
      fingerprint,
      key: key.toString('base64'),
      firstSeen: all[id]?.firstSeen ?? Date.now(),
    };
    await this.state.update(KNOWN_HOSTS_KEY, all);
  }

  async forget(host: string, port: number): Promise<void> {
    const all = { ...this.all() };
    delete all[hostKeyId(host, port)];
    await this.state.update(KNOWN_HOSTS_KEY, all);
  }
}

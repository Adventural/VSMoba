import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { utils } from 'ssh2';
import { fingerprintHostKey } from '../src/core/hostKeys.js';
import { startMockSshServer } from '../test/mockSshServer.js';

async function main(): Promise<void> {
  const root = path.resolve(process.argv[2] ?? path.join(process.cwd(), '.demo-remote'));
  const port = Number.parseInt(process.argv[3] ?? '2222', 10);
  const keyPath = path.join(process.cwd(), '.demo-host-key.pem');
  let hostKey: string;
  if (existsSync(keyPath)) {
    hostKey = readFileSync(keyPath, 'utf8');
  } else {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    hostKey = privateKey;
    writeFileSync(keyPath, hostKey);
  }
  const parsed = utils.parseKey(hostKey);
  if (parsed instanceof Error) {
    throw parsed;
  }
  writeFileSync(
    path.join(process.cwd(), '.demo-host-info.json'),
    JSON.stringify({
      fingerprint: fingerprintHostKey(parsed.getPublicSSH()),
      key: parsed.getPublicSSH().toString('base64'),
    }),
  );
  const server = await startMockSshServer({
    root,
    port,
    hostKey,
    homeDir: '/',
    acceptAnyPublicKey: true,
    interactivePty: true,
    keepRoot: true,
  });
  console.log(`VSMoba demo SSH/SFTP server on 127.0.0.1:${port} (root: ${server.root})`);

  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  setInterval(() => undefined, 1 << 30);
}

void main();

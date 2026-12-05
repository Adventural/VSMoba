import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { ClientChannel } from 'ssh2';
import { fingerprintHostKey } from '../src/core/hostKeys.js';
import {
  basenameRemote,
  dirnameRemote,
  ensureDirRemote,
  joinRemote,
  listRemote,
  readRemoteFile,
  removeRemote,
  renameRemote,
  statRemote,
  writeRemoteFile,
} from '../src/core/sftp.js';
import { expandHomePath, parseSshConfig } from '../src/core/sshConfig.js';
import { SshConnection } from '../src/core/ssh.js';
import type { SessionConfig } from '../src/core/types.js';
import { startMockSshServer, type MockSshServer } from './mockSshServer.js';

function session(overrides: Partial<SessionConfig> = {}): SessionConfig {
  return {
    id: 'test',
    kind: 'ssh',
    name: 'Mock',
    host: '127.0.0.1',
    port: 22,
    username: 'tester',
    authMethod: 'password',
    remoteRoot: '~',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('ssh config parsing', () => {
  it('parses host blocks and ignores wildcards', () => {
    const text = `
# my hosts
Host prod
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host staging
  HostName staging.example.com

Host *.internal
  User nobody
`;
    const entries = parseSshConfig(text);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].alias, 'prod');
    assert.equal(entries[0].hostName, 'prod.example.com');
    assert.equal(entries[0].user, 'deploy');
    assert.equal(entries[0].port, 2222);
    assert.equal(entries[0].identityFile, '~/.ssh/id_ed25519');
    assert.equal(entries[1].alias, 'staging');
    assert.equal(entries[1].user, undefined);
  });

  it('expands home paths', () => {
    assert.equal(expandHomePath('~/.ssh/id_rsa', '/Users/me'), '/Users/me/.ssh/id_rsa');
    assert.equal(expandHomePath('~', '/Users/me'), '/Users/me');
    assert.equal(expandHomePath('/tmp/key', '/Users/me'), '/tmp/key');
  });

  it('formats OpenSSH SHA256 fingerprints', () => {
    const fingerprint = fingerprintHostKey(Buffer.from('host-key'));
    assert.match(fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    assert.equal(fingerprint, fingerprintHostKey(Buffer.from('host-key')));
    assert.notEqual(fingerprint, fingerprintHostKey(Buffer.from('other-key')));
  });
});

describe('ssh + sftp against a local mock server', () => {
  let server: MockSshServer;
  let connection: SshConnection;

  before(async () => {
    server = await startMockSshServer();

    connection = new SshConnection('test-conn', session({ port: server.port }), {
      connectTimeout: 8000,
      keepaliveInterval: 0,
    });
    await connection.connect({ password: 's3cret' }, () => true);
    assert.ok(connection.isConnected);
    assert.ok(connection.lastHostKey);
    assert.match(connection.lastHostKey!.fingerprint, /^SHA256:/);
  });

  after(async () => {
    connection.dispose();
    await server.close();
  });

  it('rejects wrong credentials', async () => {
    const bad = new SshConnection('bad', session({ port: server.port }), {
      connectTimeout: 5000,
      keepaliveInterval: 0,
    });
    await assert.rejects(bad.connect({ password: 'wrong' }, () => true));
    bad.dispose();
  });

  it('fails the connection when the host key is not accepted', async () => {
    const strict = new SshConnection('strict', session({ port: server.port }), {
      connectTimeout: 5000,
      keepaliveInterval: 0,
    });
    await assert.rejects(strict.connect({ password: 's3cret' }, () => false));
    assert.ok(strict.lastHostKey);
    strict.dispose();
  });

  it('runs commands over an exec channel', async () => {
    const result = await connection.exec('printf hello');
    assert.equal(result.stdout, 'hello');
    assert.equal(result.code, 0);
  });

  it('resolves the home directory', async () => {
    const root = await connection.resolveRoot('~');
    assert.equal(root, server.root);
  });

  it('resolves an absolute remote root without leaking the local path', async () => {
    assert.equal(await connection.resolveRoot('/'), '/');
    assert.equal(await connection.resolveRoot('/work'), '/work');
  });

  it('reads, writes, lists, renames and deletes remote files', async () => {
    const sftp = await connection.getSftp();
    await ensureDirRemote(sftp, '/work/deep/nested');

    const filePath = '/work/deep/nested/hello.txt';
    await writeRemoteFile(sftp, filePath, Buffer.from('hello sftp'));
    const stats = await statRemote(sftp, filePath);
    assert.equal(stats.size, 10);

    const content = await readRemoteFile(sftp, filePath);
    assert.equal(content.toString('utf8'), 'hello sftp');

    await writeRemoteFile(sftp, filePath, Buffer.from('updated'));
    assert.equal((await readRemoteFile(sftp, filePath)).toString('utf8'), 'updated');

    const entries = await listRemote(sftp, '/work/deep/nested');
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ['hello.txt'],
    );
    assert.equal(entries[0].type, 'file');

    await renameRemote(sftp, filePath, '/work/deep/nested/renamed.txt', false);
    assert.equal((await readRemoteFile(sftp, '/work/deep/nested/renamed.txt')).toString('utf8'), 'updated');

    await removeRemote(sftp, '/work', true);
    await assert.rejects(statRemote(sftp, '/work'), (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 2);
      return true;
    });
  });

  it('opens an interactive shell channel', async () => {
    const channel: ClientChannel = await connection.openShell({ cols: 100, rows: 30 });
    let output = '';
    channel.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    channel.write('echo shell-ok\n');

    const deadline = Date.now() + 5000;
    while (!output.includes('shell-ok') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(output, /shell-ok/);
    channel.close();
  });
});

describe('remote path helpers', () => {
  it('joins and splits POSIX paths', () => {
    assert.equal(joinRemote('/', 'README.md'), '/README.md');
    assert.equal(joinRemote('/work/deep/', 'a.txt'), '/work/deep/a.txt');
    assert.equal(dirnameRemote('/work/deep/a.txt'), '/work/deep');
    assert.equal(dirnameRemote('/a.txt'), '/');
    assert.equal(basenameRemote('/work/deep/a.txt'), 'a.txt');
  });
});

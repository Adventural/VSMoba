import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ClientChannel } from 'ssh2';

export interface TerminalDimensions {
  cols: number;
  rows: number;
}

export interface TerminalShell {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: Buffer) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

export function sshShell(channel: ClientChannel): TerminalShell {
  let closed = false;
  const pendingData: Buffer[] = [];
  const dataListeners: Array<(data: Buffer) => void> = [];
  const closeListeners: Array<() => void> = [];

  const emitData = (data: Buffer): void => {
    if (dataListeners.length === 0) {
      pendingData.push(data);
      return;
    }
    for (const listener of dataListeners) {
      listener(data);
    }
  };
  const emitClose = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    for (const listener of closeListeners) {
      listener();
    }
  };

  channel.on('data', emitData);
  channel.stderr.on('data', emitData);
  channel.on('close', emitClose);
  channel.on('error', emitClose);

  return {
    write(data: string) {
      if (!closed) {
        channel.write(data);
      }
    },
    resize(cols: number, rows: number) {
      if (!closed) {
        channel.setWindow(rows, cols, 0, 0);
      }
    },
    onData(listener) {
      dataListeners.push(listener);
      while (pendingData.length > 0) {
        const chunk = pendingData.shift();
        if (chunk) {
          listener(chunk);
        }
      }
    },
    onClose(listener) {
      if (closed) {
        listener();
      } else {
        closeListeners.push(listener);
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        channel.close();
      } catch {
        // already closed
      }
    },
  };
}

export interface LocalShellOptions {
  scriptPath: string;
  cwd: string;
  shell: string;
  dimensions: TerminalDimensions;
}

/**
 * Local shell through a small Python PTY bridge. Python's pty.fork gives the
 * shell a real terminal (prompt, colors, line editing) without native modules.
 */
export function spawnLocalShell(options: LocalShellOptions): TerminalShell {
  const python = resolvePython();
  const child = spawn(
    python,
    [options.scriptPath, options.shell, String(options.dimensions.cols), String(options.dimensions.rows)],
    {
      cwd: options.cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
      },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    },
  );

  const pendingData: Buffer[] = [];
  const dataListeners: Array<(data: Buffer) => void> = [];
  const closeListeners: Array<() => void> = [];
  let closed = false;
  let control: NodeJS.WritableStream | null = extractControl(child);

  const emitData = (data: Buffer): void => {
    if (dataListeners.length === 0) {
      pendingData.push(data);
      return;
    }
    for (const listener of dataListeners) {
      listener(data);
    }
  };
  const emitClose = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    for (const listener of closeListeners) {
      listener();
    }
  };

  child.stdout?.on('data', emitData);
  child.stderr?.on('data', (data: Buffer) => {
    const text = data.toString('utf8');
    if (text.trim()) {
      emitData(Buffer.from(`\r\n${text}`));
    }
  });
  child.on('error', emitClose);
  child.on('exit', emitClose);

  return {
    write(data: string) {
      if (!closed) {
        child.stdin?.write(data);
      }
    },
    resize(cols: number, rows: number) {
      if (!closed && control) {
        try {
          control.write(`${cols},${rows}\n`);
        } catch {
          // control closed
        }
      }
    },
    onData(listener) {
      dataListeners.push(listener);
      while (pendingData.length > 0) {
        const chunk = pendingData.shift();
        if (chunk) {
          listener(chunk);
        }
      }
    },
    onClose(listener) {
      if (closed) {
        listener();
      } else {
        closeListeners.push(listener);
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      if (control) {
        try {
          control.end();
        } catch {
          // ignore
        }
        control = null;
      }
    },
  };
}

function resolvePython(): string {
  if (process.env.VSMOBA_PYTHON) {
    return process.env.VSMOBA_PYTHON;
  }
  for (const candidate of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'python3';
}

function extractControl(child: ChildProcess): NodeJS.WritableStream | null {
  const streams = child.stdio;
  const stream = Array.isArray(streams) ? streams[3] : undefined;
  return (stream as NodeJS.WritableStream | undefined) ?? null;
}

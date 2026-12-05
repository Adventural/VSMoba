export interface SshHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

/**
 * Minimal `~/.ssh/config` parser: enough to offer "import host" for the
 * common directives. Includes, Match blocks and wildcard-only hosts are
 * intentionally ignored.
 */
export function parseSshConfig(text: string): SshHostEntry[] {
  const entries: SshHostEntry[] = [];
  let current: SshHostEntry | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) {
      continue;
    }
    const match = /^(\S+)\s+(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    const value = unquote(match[2].trim());

    if (key === 'host') {
      const alias = value.split(/\s+/)[0];
      if (alias && !alias.includes('*') && !alias.includes('?')) {
        current = { alias };
        entries.push(current);
      } else {
        current = undefined;
      }
      continue;
    }
    if (!current) {
      continue;
    }
    switch (key) {
      case 'hostname':
        current.hostName = value;
        break;
      case 'user':
        current.user = value;
        break;
      case 'port': {
        const port = Number.parseInt(value, 10);
        if (Number.isFinite(port)) {
          current.port = port;
        }
        break;
      }
      case 'identityfile':
        current.identityFile = value;
        break;
      default:
        break;
    }
  }

  return entries.filter((entry) => Boolean(entry.hostName || entry.user || entry.identityFile));
}

function stripComment(line: string): string {
  let inQuote = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      inQuote = !inQuote;
    } else if (char === '#' && !inQuote) {
      return line.slice(0, index);
    }
  }
  return line;
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}

export function expandHomePath(path: string, home: string): string {
  if (path === '~') {
    return home;
  }
  if (path.startsWith('~/')) {
    return `${home}/${path.slice(2)}`;
  }
  return path;
}

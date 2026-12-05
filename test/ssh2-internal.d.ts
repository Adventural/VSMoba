declare module 'ssh2/lib/protocol/SFTP.js' {
  export const OPEN_MODE: {
    READ: number;
    WRITE: number;
    APPEND: number;
    CREAT: number;
    TRUNC: number;
    EXCL: number;
  };
  export const STATUS_CODE: {
    OK: number;
    EOF: number;
    NO_SUCH_FILE: number;
    PERMISSION_DENIED: number;
    FAILURE: number;
    BAD_MESSAGE: number;
    NO_CONNECTION: number;
    CONNECTION_LOST: number;
    OP_UNSUPPORTED: number;
  };
  export class Stats {
    constructor(attrs: {
      mode?: number;
      size?: number;
      uid?: number;
      gid?: number;
      atime?: number;
      mtime?: number;
    });
  }
  export class SFTPStream {
    on(event: string, listener: (...args: never[]) => void): this;
    status(id: number, code: number, message?: string): void;
    handle(id: number, handle: Buffer): void;
    data(id: number, data: Buffer): void;
    name(id: number, names: unknown): void;
    attrs(id: number, attrs: unknown): void;
    end(): void;
  }
}

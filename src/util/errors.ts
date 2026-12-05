export class UserCancelledError extends Error {
  constructor(message = 'Cancelled') {
    super(message);
    this.name = 'UserCancelledError';
  }
}

export function isUserCancelled(error: unknown): boolean {
  return error instanceof UserCancelledError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return JSON.stringify(error);
}

export function isPassphraseError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('passphrase') ||
    lower.includes('encrypted private') ||
    lower.includes('bad decrypt') ||
    lower.includes('integrity check failed')
  );
}

export function isAuthenticationError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('all configured authentication methods failed') ||
    lower.includes('permission denied') ||
    lower.includes('authentication failed')
  );
}

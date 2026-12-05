import * as vscode from 'vscode';

export function isChinese(): boolean {
  return vscode.env.language.toLowerCase().startsWith('zh');
}

/** Tiny runtime translation helper for the extension UI strings. */
export function t(english: string, chinese: string): string {
  return isChinese() ? chinese : english;
}

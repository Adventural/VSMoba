import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import type { AuthMethod, SessionConfig, SessionDraft } from '../core/types';
import { t } from '../i18n';
import type { SessionStore } from '../services/sessionStore';
import { errorMessage } from '../util/errors';

interface FormState {
  mode: 'create' | 'edit';
  id?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath: string;
  remoteRoot: string;
}

interface FormMessage {
  type: 'submit' | 'cancel' | 'pickKey';
  action?: 'save' | 'connect';
  data?: {
    name?: string;
    host?: string;
    port?: number | string;
    username?: string;
    authMethod?: string;
    privateKeyPath?: string;
    remoteRoot?: string;
  };
}

function tildePath(absolute: string): string {
  const home = homedir();
  if (absolute === home) {
    return '~';
  }
  if (absolute.startsWith(`${home}/`)) {
    return `~/${absolute.slice(home.length + 1)}`;
  }
  return absolute;
}

export class SessionForm {
  private panel: vscode.WebviewPanel | undefined;
  private state: FormState | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly store: SessionStore,
    private readonly onConnect: (session: SessionConfig) => Promise<void>,
  ) {}

  async open(session?: SessionConfig, prefill?: Partial<SessionDraft>): Promise<void> {
    const isEdit = session !== undefined;
    const state: FormState = {
      mode: isEdit ? 'edit' : 'create',
      id: session?.id,
      name: session?.name ?? prefill?.name ?? '',
      host: session?.host ?? prefill?.host ?? '',
      port: session?.port ?? prefill?.port ?? 22,
      username: session?.username ?? prefill?.username ?? process.env.USER ?? '',
      authMethod:
        session?.authMethod ??
        prefill?.authMethod ??
        (prefill?.privateKeyPath ? 'privateKey' : 'auto'),
      privateKeyPath: session?.privateKeyPath ?? prefill?.privateKeyPath ?? '',
      remoteRoot: session?.remoteRoot ?? prefill?.remoteRoot ?? '~',
    };
    this.state = state;

    if (this.panel) {
      this.panel.title = isEdit
        ? t(`Edit ${state.name}`, `编辑 ${state.name}`)
        : t('New SSH Session', '新建 SSH 会话');
      this.panel.webview.html = this.render(state);
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'vsmoba.sessionForm',
      isEdit ? t(`Edit ${state.name}`, `编辑 ${state.name}`) : t('New SSH Session', '新建 SSH 会话'),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'remote.svg');
    panel.webview.html = this.render(state);
    this.panel = panel;

    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.state = undefined;
      }
    });

    panel.webview.onDidReceiveMessage(async (message: FormMessage) => {
      if (message.type === 'cancel') {
        panel.dispose();
        return;
      }
      if (message.type === 'pickKey') {
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: t('Use Private Key', '使用私钥'),
          defaultUri: vscode.Uri.file(`${homedir()}/.ssh`),
          filters: { 'All files': ['*'] },
        });
        if (uris?.[0]) {
          await panel.webview.postMessage({ type: 'keyPicked', path: tildePath(uris[0].fsPath) });
        }
        return;
      }
      if (message.type === 'submit' && this.state) {
        await this.handleSubmit(panel, this.state, message);
      }
    });
  }

  private async handleSubmit(
    panel: vscode.WebviewPanel,
    state: FormState,
    message: FormMessage,
  ): Promise<void> {
    const data = message.data ?? {};
    const authMethod: AuthMethod =
      data.authMethod === 'privateKey' ? 'privateKey' : data.authMethod === 'auto' ? 'auto' : 'password';
    const draft: SessionDraft = {
      name: (data.name ?? '').trim(),
      host: (data.host ?? '').trim(),
      port: Number.parseInt(String(data.port ?? '22'), 10),
      username: (data.username ?? '').trim(),
      authMethod,
      privateKeyPath: (data.privateKeyPath ?? '').trim() || undefined,
      remoteRoot: (data.remoteRoot ?? '').trim() || '~',
    };

    try {
      if (!draft.host) {
        throw new Error(t('Host is required.', '请填写主机地址。'));
      }
      if (!draft.username) {
        throw new Error(t('Username is required.', '请填写用户名。'));
      }
      if (!Number.isFinite(draft.port) || draft.port < 1 || draft.port > 65535) {
        throw new Error(t('Port must be a number between 1 and 65535.', '端口必须是 1 到 65535 之间的数字。'));
      }
      if (authMethod === 'privateKey' && !draft.privateKeyPath) {
        throw new Error(
          t(
            'Choose a private key file, or switch to password authentication.',
            '请选择私钥文件，或切换到密码认证。',
          ),
        );
      }

      const saved =
        state.mode === 'edit' && state.id
          ? await this.store.update(state.id, draft)
          : await this.store.add(draft);

      if (state.mode === 'create') {
        state.mode = 'edit';
        state.id = saved.id;
        state.name = saved.name;
        panel.title = t(`Edit ${saved.name}`, `编辑 ${saved.name}`);
      }

      if (message.action === 'connect') {
        await this.onConnect(saved);
      }
      panel.dispose();
    } catch (error) {
      await panel.webview.postMessage({ type: 'error', message: errorMessage(error) });
    }
  }

  private render(state: FormState): string {
    const nonce = randomBytes(16).toString('base64');
    const initialState = JSON.stringify(state).replace(/</g, '\\u003c');
    const title =
      state.mode === 'edit' ? t('Edit SSH session', '编辑 SSH 会话') : t('New SSH session', '新建 SSH 会话');
    const messages = JSON.stringify({
      hostRequired: t('Host is required.', '请填写主机地址。'),
      usernameRequired: t('Username is required.', '请填写用户名。'),
      portInvalid: t('Port must be between 1 and 65535.', '端口必须是 1 到 65535 之间的数字。'),
      keyRequired: t(
        'Choose a private key file, or switch to password authentication.',
        '请选择私钥文件，或切换到密码认证。',
      ),
    }).replace(/</g, '\\u003c');

    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0; padding: 32px 20px 64px;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
  }
  .card {
    max-width: 640px; margin: 0 auto;
    background: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25));
    border-radius: 10px; padding: 28px 28px 20px;
    box-shadow: 0 10px 30px rgba(0,0,0,.18);
  }
  header { display: flex; gap: 14px; align-items: center; margin-bottom: 22px; }
  .logo {
    width: 42px; height: 42px; border-radius: 10px; flex: 0 0 auto;
    display: flex; align-items: center; justify-content: center;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  }
  .logo svg { width: 22px; height: 22px; }
  h1 { font-size: 19px; font-weight: 600; margin: 0 0 2px; letter-spacing: .2px; }
  .sub { margin: 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
  .error {
    margin-bottom: 16px; padding: 9px 12px; border-radius: 6px;
    background: var(--vscode-inputValidation-errorBackground, rgba(255,0,0,.12));
    border: 1px solid var(--vscode-inputValidation-errorBorder, rgba(255,0,0,.45));
    color: var(--vscode-errorForeground, #f48771); font-size: 12px;
  }
  form { display: flex; flex-direction: column; gap: 14px; }
  .row { display: grid; grid-template-columns: 1fr; gap: 14px; }
  .row.two { grid-template-columns: 1fr 1fr; }
  .row.host { grid-template-columns: 1fr 120px; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  label > span { font-weight: 600; color: var(--vscode-foreground); }
  input, select {
    width: 100%; padding: 7px 9px; border-radius: 5px; font-size: 13px;
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35));
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font-family: var(--vscode-font-family); outline: none;
  }
  input:focus, select:focus { border-color: var(--vscode-focusBorder); box-shadow: 0 0 0 1px var(--vscode-focusBorder); }
  input::placeholder { color: var(--vscode-input-placeholderForeground); }
  .with-button { display: flex; gap: 6px; }
  .with-button input { flex: 1 1 auto; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 11.5px; line-height: 1.5; }
  footer { display: flex; gap: 10px; align-items: center; margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--vscode-widget-border, rgba(128,128,128,.2)); }
  .spacer { flex: 1 1 auto; }
  button { font-family: var(--vscode-font-family); font-size: 13px; border-radius: 5px; padding: 7px 14px; cursor: pointer; border: 1px solid transparent; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.ghost { white-space: nowrap; background: transparent; color: var(--vscode-textLink-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35)); padding: 0 10px; }
  button:disabled { opacity: .55; cursor: default; }
  @media (max-width: 560px) { .row.two, .row.host { grid-template-columns: 1fr; } }
  @media (max-width: 460px) {
    body { padding: 10px 6px 24px; }
    .card { padding: 16px 14px 10px; box-shadow: none; }
    header { gap: 10px; margin-bottom: 12px; }
    .logo { width: 32px; height: 32px; border-radius: 8px; }
    .logo svg { width: 18px; height: 18px; }
    h1 { font-size: 15px; }
    .sub { display: none; }
    form { gap: 10px; } label { gap: 4px; }
    input, select { padding: 6px 8px; font-size: 12px; }
    footer { margin-top: 14px; padding-top: 12px; flex-wrap: wrap; }
    button { padding: 6px 10px; font-size: 12px; }
  }
</style>
</head>
<body>
<main class="card">
  <header>
    <div class="logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 7h16M4 12h10M4 17h7"/><path d="M17 15l3 3-3 3"/><path d="M20 18h-5"/>
      </svg>
    </div>
    <div>
      <h1>${title}</h1>
      <p class="sub">${t(
        'SSH + SFTP · passwords are prompted on every connection',
        'SSH + SFTP · 密码不保存，每次连接时输入',
      )}</p>
    </div>
  </header>

  <div id="error" class="error" hidden></div>

  <form id="form" autocomplete="off" novalidate>
    <label><span>${t('Name', '名称')}</span><input id="name" placeholder="${t(
      'Production web server',
      '生产环境 Web 服务器',
    )}" /></label>

    <div class="row host">
      <label><span>${t('Host', '主机')}</span><input id="host" placeholder="${t(
        'example.com or 10.0.0.5',
        'example.com 或 10.0.0.5',
      )}" required /></label>
      <label><span>${t('Port', '端口')}</span><input id="port" type="number" min="1" max="65535" value="22" required /></label>
    </div>

    <div class="row two">
      <label><span>${t('Username', '用户名')}</span><input id="username" required /></label>
      <label><span>${t('Authentication', '认证方式')}</span>
        <select id="auth">
          <option value="auto">${t('Auto (key / agent, then password)', '自动（密钥 / agent，失败后询问密码）')}</option>
          <option value="password">${t('Password', '密码')}</option>
          <option value="privateKey">${t('Private key', '私钥')}</option>
        </select>
      </label>
    </div>

    <div id="keyRow" class="row" hidden>
      <label><span>${t('Private key', '私钥')}</span>
        <div class="with-button">
          <input id="privateKeyPath" placeholder="~/.ssh/id_ed25519" />
          <button type="button" id="browseKey" class="ghost">${t('Browse…', '浏览…')}</button>
        </div>
      </label>
    </div>

    <label><span>${t('Remote root', '远程根目录')}</span><input id="remoteRoot" placeholder="~" /></label>

    <div class="hint">
      ${t(
        'Passwords and passphrases are never saved. You will be asked every time you connect. Only this session configuration is stored in .vscode/vsmoba/sessions.json.',
        '密码和私钥口令不会保存，每次连接时都会提示输入。工作区 .vscode/vsmoba/sessions.json 只保存会话配置（主机、端口、用户名等）。',
      )}
    </div>

    <footer>
      <button type="button" id="cancel" class="secondary">${t('Cancel', '取消')}</button>
      <span class="spacer"></span>
      <button type="button" id="save" class="secondary">${t('Save', '保存')}</button>
      <button type="submit" id="saveConnect" class="primary">${t('Save & Connect', '保存并连接')}</button>
    </footer>
  </form>
</main>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const STATE = ${initialState};
  const MSG = ${messages};

  const $ = (id) => document.getElementById(id);
  const form = $('form');
  const errorBox = $('error');
  const auth = $('auth');
  const keyRow = $('keyRow');
  const saveBtn = $('save');
  const connectBtn = $('saveConnect');

  function fill() {
    $('name').value = STATE.name || '';
    $('host').value = STATE.host || '';
    $('port').value = STATE.port || 22;
    $('username').value = STATE.username || '';
    auth.value = STATE.authMethod || 'auto';
    $('privateKeyPath').value = STATE.privateKeyPath || '';
    $('remoteRoot').value = STATE.remoteRoot || '~';
    syncAuth();
  }

  function syncAuth() {
    keyRow.hidden = auth.value !== 'privateKey';
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = false;
    errorBox.scrollIntoView({ block: 'nearest' });
    saveBtn.disabled = false;
    connectBtn.disabled = false;
  }

  function hideError() { errorBox.hidden = true; }

  function collect() {
    return {
      name: $('name').value.trim(),
      host: $('host').value.trim(),
      port: Number($('port').value),
      username: $('username').value.trim(),
      authMethod: auth.value,
      privateKeyPath: $('privateKeyPath').value.trim(),
      remoteRoot: $('remoteRoot').value.trim() || '~'
    };
  }

  function submit(action) {
    hideError();
    const data = collect();
    if (!data.host) return showError(MSG.hostRequired);
    if (!data.username) return showError(MSG.usernameRequired);
    if (!Number.isFinite(data.port) || data.port < 1 || data.port > 65535) return showError(MSG.portInvalid);
    if (data.authMethod === 'privateKey' && !data.privateKeyPath) return showError(MSG.keyRequired);
    saveBtn.disabled = true;
    connectBtn.disabled = true;
    vscode.postMessage({ type: 'submit', action, data });
  }

  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  saveBtn.addEventListener('click', () => submit('save'));
  form.addEventListener('submit', (event) => { event.preventDefault(); submit('connect'); });
  auth.addEventListener('change', syncAuth);
  $('browseKey').addEventListener('click', () => vscode.postMessage({ type: 'pickKey' }));

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (message.type === 'error') showError(message.message);
    else if (message.type === 'keyPicked') $('privateKeyPath').value = message.path;
  });

  fill();
  $(STATE.host ? 'name' : 'host').focus();
</script>
</body>
</html>`;
  }
}

import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type SshPrompt } from './ssh-auth.js';
import { type EnvironmentAppearance } from './environment.js';

export function promptSsh(host: string, prompt: SshPrompt, signal: AbortSignal, appearance: EnvironmentAppearance, parent?: BrowserWindow): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  const file = fileURLToPath(new URL('./ssh-auth.html', import.meta.url));
  if (parent && (parent.isDestroyed() || !parent.isVisible())) parent = undefined;
  const page = new BrowserWindow({ title: `Papilot · SSH · ${host}`, parent, modal: Boolean(parent), show: false,
    width: 560, height: 425, minWidth: 420, minHeight: 345, autoHideMenuBar: true, backgroundColor: appearance.dark ? '#171a23' : '#f4f7fc',
    webPreferences: { preload: fileURLToPath(new URL('./ssh-auth-preload.cjs', import.meta.url)), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const trusted = (event: IpcMainInvokeEvent) => event.senderFrame === page.webContents.mainFrame && event.senderFrame?.url === pathToFileURL(file).href;
  page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.webContents.on('will-navigate', event => event.preventDefault());
  page.webContents.on('will-attach-webview', event => event.preventDefault());
  page.webContents.ipc.handle('papilot:ssh-prompt:get', event => trusted(event) ? { host, ...prompt, appearance } : null);
  return new Promise(resolve => {
    let answer: string | null = null;
    const close = () => { if (!page.isDestroyed()) page.close(); };
    signal.addEventListener('abort', close, { once: true });
    page.webContents.ipc.handle('papilot:ssh-prompt:answer', (event, value: unknown) => {
      if (!trusted(event) || value !== null && (typeof value !== 'string' || /[\r\n\0]/.test(value) || Buffer.byteLength(value) > 4096)) return;
      answer = typeof value === 'string' && (prompt.kind === 'secret' || prompt.kind === 'confirm' && value === 'yes') ? value : null;
      close();
    });
    page.on('closed', () => { signal.removeEventListener('abort', close); resolve(answer); });
    page.once('ready-to-show', () => { if (!signal.aborted && !page.isDestroyed()) page.show(); });
    void page.loadFile(file).catch(close);
  });
}

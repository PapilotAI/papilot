import { BrowserWindow, clipboard, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { distributions, prepareWsl } from './wsl.js';
import { environmentName, validEnvironment, type Environment, type EnvironmentAppearance, type EnvironmentStage } from './environment.js';
import { environmentError } from './environment-text.js';
import { sshHosts } from './ssh-config.js';

import { inspectEnvironment, setupLinks, type SetupLink } from './environment-check.js';

let opened: BrowserWindow | undefined;
export type EnvironmentRequest = { parent: BrowserWindow; signal: AbortSignal; progress: (text: string) => void; whenUploading(): void; beginActivation(): void };
export function chooseEnvironment(options: { parent?: BrowserWindow; current: Environment | null; assets: string; root: string; error?: string; appearance: EnvironmentAppearance;
  apply: (value: Environment, request: EnvironmentRequest) => Promise<(() => void) | void> }) {
  if (opened) { opened.focus(); return; }
  const file = fileURLToPath(new URL('./environment.html', import.meta.url));
  const { locale, dark } = options.appearance;
  const localize = (message: string) => environmentError(message, locale);
  const page = new BrowserWindow({ title: /^zh\b/i.test(locale) ? 'Papilot · 运行环境' : 'Papilot · Environment', width: 820, height: 755, minWidth: 570, minHeight: 595,
    parent: options.parent, modal: Boolean(options.parent), autoHideMenuBar: true, backgroundColor: dark ? '#171a23' : '#f4f7fc',
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  opened = page;
  page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.webContents.on('will-navigate', event => event.preventDefault());
  const trusted = (event: IpcMainInvokeEvent) => event.sender === page.webContents && event.senderFrame === page.webContents.mainFrame && event.senderFrame?.url === pathToFileURL(file).href;
  let activating = false;
  let preparation: AbortController | undefined;
  const progress = (text: string) => { if (!page.isDestroyed()) page.webContents.send('papilot:environment:progress', text); };
  const stage = (value: EnvironmentStage) => { if (!page.isDestroyed()) page.webContents.send('papilot:environment:stage', value); };
  const handlers: Record<string, (event: IpcMainInvokeEvent, ...args: any[]) => unknown> = {
    info: async () => {
      let available: string[] = [], discoveryError = '';
      const windows = process.platform === 'win32';
      if (windows) try { available = await distributions(); } catch (failure) { discoveryError = failure instanceof Error ? failure.message : String(failure); }
      return { current: options.current, distributions: available, sshHosts: sshHosts(), windows, platform: process.platform, nativeName: environmentName({ kind: 'native' }),
        appearance: options.appearance, startupError: localize(options.error || ''), discoveryError: localize(discoveryError) };
    },
    inspect: async (_event, value: Environment) => {
      if (preparation) throw new Error('Wait for setup to finish.');
      if (!validEnvironment(value) || value.kind === 'ssh') throw new Error('Choose a local environment to inspect.');
      return inspectEnvironment(value, options.assets, options.root);
    },
    prepare: async (_event, value: Environment) => {
      if (preparation || !validEnvironment(value) || value.kind !== 'wsl') throw new Error('Choose a WSL distribution after setup finishes.');
      preparation = new AbortController();
      try {
        const report = await inspectEnvironment(value, options.assets, options.root);
        if (!report.canPrepare) throw new Error('Install Linux Node.js 22.22+ and npm, then check again.');
        await prepareWsl(value.distribution, options.assets, progress, preparation.signal);
        return true;
      }
      finally { preparation = undefined; }
    },
    cancel: () => { if (!activating) preparation?.abort(new Error('Connection or setup cancelled.')); },
    apply: async (_event, value: Environment) => {
      if (preparation) throw new Error('Wait for setup to finish.');
      if (!validEnvironment(value)) throw new Error('Enter an SSH host alias or user@hostname.');
      preparation = new AbortController();
      let activate: (() => void) | void;
      try {
        if (value.kind === 'wsl' && !(await distributions()).includes(value.distribution)) throw new Error('Choose an installed distribution.');
        preparation.signal.throwIfAborted();
        activate = await options.apply(value, { parent: page, signal: preparation.signal, progress,
          whenUploading: () => stage('uploading'), beginActivation: () => { activating = true; stage('activating'); } });
      } finally { activating = false; preparation = undefined; }
      if (!page.isDestroyed()) page.close();
      activate?.();
    },
    help: (_event, key: SetupLink = 'wsl') => {
      if (!Object.hasOwn(setupLinks, key)) throw new Error('Unknown installation guide.');
      return shell.openExternal(setupLinks[key]);
    },
    copyInstall: () => clipboard.writeText('wsl --install -d Ubuntu'),
  };
  for (const [name, handle] of Object.entries(handlers)) ipcMain.handle(`papilot:environment:${name}`, async (event, ...args) => {
    if (!trusted(event)) throw new Error('This action is only available in the environment chooser.');
    try { return await handle(event, ...args); }
    catch (error) { throw new Error(localize(error instanceof Error ? error.message : String(error))); }
  });
  page.on('close', event => { if (preparation) event.preventDefault(); });
  page.on('closed', () => { preparation?.abort(); opened = undefined; for (const name of Object.keys(handlers)) ipcMain.removeHandler(`papilot:environment:${name}`); });
  void page.loadFile(file);
}

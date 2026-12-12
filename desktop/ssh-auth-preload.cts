import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('papilotSshPrompt', {
  get: () => ipcRenderer.invoke('papilot:ssh-prompt:get'),
  answer: (value: string | null) => ipcRenderer.invoke('papilot:ssh-prompt:answer', value),
});

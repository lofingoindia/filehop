// Sandboxed preload: may only require 'electron'. Shared imports below are type-only.
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AppState, DesktopPanel, FileHopApi, Settings, Transfer } from '../shared/types';

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_e: unknown, value: T) => cb(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

let pendingPanel: DesktopPanel | null = null;
let navigate: ((panel: DesktopPanel) => void) | null = null;
ipcRenderer.on('navigate', (_event, panel: DesktopPanel) => {
  if (navigate) navigate(panel);
  else pendingPanel = panel;
});

const api: FileHopApi = {
  getState: () => ipcRenderer.invoke('state:get'),
  pickFiles: () => ipcRenderer.invoke('shares:pick'),
  addFiles: (files: File[]) => ipcRenderer.invoke('shares:add', files.map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  removeShare: (id: string) => ipcRenderer.invoke('shares:remove', id),
  setPaused: (id: string, paused: boolean) => ipcRenderer.invoke('shares:pause', id, paused),
  setAudience: (id, mode, recipients) => ipcRenderer.invoke('shares:audience', id, mode, recipients),
  setLinkEnabled: (id, enabled) => ipcRenderer.invoke('shares:link', id, enabled),
  regenerateToken: (id: string) => ipcRenderer.invoke('shares:regenerate', id),
  showInFolder: (id: string) => ipcRenderer.invoke('shares:reveal', id),
  copyLink: (id: string) => ipcRenderer.invoke('shares:copy', id),
  setSettings: (patch: Partial<Settings>) => ipcRenderer.invoke('settings:set', patch),
  inviteDevice: () => ipcRenderer.invoke('devices:invite'),
  cancelInvite: () => ipcRenderer.invoke('devices:cancel'),
  revokeDevice: (id) => ipcRenderer.invoke('devices:revoke', id),
  quit: () => ipcRenderer.invoke('app:quit'),
  onNavigate: (cb) => {
    navigate = cb;
    if (pendingPanel) {
      cb(pendingPanel);
      pendingPanel = null;
    }
    return () => { navigate = null; };
  },
  onState: (cb: (s: AppState) => void) => subscribe('state', cb),
  onTransfers: (cb: (t: Transfer[]) => void) => subscribe('transfers', cb),
};

contextBridge.exposeInMainWorld('filehop', api);

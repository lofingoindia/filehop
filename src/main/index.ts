import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fsp from 'node:fs/promises';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  protocol,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import QRCode from 'qrcode';
import type { AppState, NetworkState, Settings, Share, ShareView, Transfer } from '../shared/types';
import { JsonStore, loadData } from './store';
import { ShareManager } from './shares';
import { listInterfaces, pickInterface } from './network';
import { FileHopServer } from '../server/server';

const APP_HOST = 'filehop';
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main(): void {
  const dataFile = path.join(app.getPath('userData'), 'filehop.json');
  const data = loadData(dataFile);
  let settings: Settings = data.settings;
  const store = new JsonStore(dataFile);
  const manager = new ShareManager();
  const server = new FileHopServer(manager, path.join(app.getAppPath(), 'src', 'server', 'mobile'));
  let network: NetworkState = { interfaces: [], active: null, port: null, error: null };
  let win: BrowserWindow | null = null;
  const qrCache = new Map<string, string>();

  const persist = () => store.save({ settings, shares: manager.list() });
  manager.on('persist', persist);
  manager.on('update', pushState);
  manager.load(data.shares);

  // ---- network: bind to the chosen interface, follow IP changes --------------------------------
  let binding: Promise<void> = Promise.resolve();
  function rebind(force = false): Promise<void> {
    binding = binding.then(async () => {
      const interfaces = listInterfaces();
      const active = pickInterface(interfaces, settings.interfaceName);
      const same =
        !force && active?.address === network.active?.address && active?.name === network.active?.name && !network.error;
      network = { ...network, interfaces };
      if (same) return pushState();
      await server.stop();
      network = { interfaces, active, port: null, error: null };
      if (!active) {
        network.error = 'not-connected';
      } else {
        try {
          network.port = await server.listen(active.address, settings.port);
        } catch (err) {
          network.error = (err as Error).message;
        }
      }
      pushState();
    });
    return binding;
  }
  let lastInterfaces = '';
  setInterval(() => {
    const now = JSON.stringify(listInterfaces());
    if (now !== lastInterfaces) {
      lastInterfaces = now;
      void rebind();
    }
  }, 3000);

  // ---- state for the renderer ------------------------------------------------------------------
  function shareUrl(s: Share): string | null {
    if (!network.active || !network.port) return null;
    return `http://${network.active.address}:${network.port}/s/${s.id}/${s.token}`;
  }

  async function qrFor(url: string): Promise<string> {
    let qr = qrCache.get(url);
    if (!qr) {
      const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 0 });
      qr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      if (qrCache.size > 200) qrCache.clear();
      qrCache.set(url, qr);
    }
    return qr;
  }

  async function buildState(): Promise<AppState> {
    const shares: ShareView[] = [];
    for (const s of manager.list()) {
      const { token: _t, statSize: _s, statMtimeMs: _m, ...rest } = s;
      const url = shareUrl(s);
      shares.push({ ...rest, url, qr: url ? await qrFor(url) : null });
    }
    return { shares, network, settings };
  }

  let statePending = false;
  function pushState(): void {
    if (statePending) return;
    statePending = true;
    setTimeout(async () => {
      statePending = false;
      if (win && !win.isDestroyed()) win.webContents.send('state', await buildState());
    }, 30);
  }

  let transfersPending: Transfer[] | null = null;
  server.on('transfers', (list: Transfer[]) => {
    const first = !transfersPending;
    transfersPending = list;
    if (!first) return;
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.webContents.send('transfers', transfersPending);
      transfersPending = null;
    }, 100);
  });

  // ---- IPC: small, validated surface ------------------------------------------------------------
  function handle(channel: string, fn: (...args: any[]) => unknown): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      // URL.origin is "null" for custom schemes, so compare protocol and host instead.
      const url = event.senderFrame ? new URL(event.senderFrame.url) : null;
      if (!win || event.sender !== win.webContents || url?.protocol !== 'app:' || url.host !== APP_HOST) {
        throw new Error('Unauthorized');
      }
      return fn(...args);
    });
  }
  const shareArg = (id: unknown) => {
    const s = typeof id === 'string' ? manager.get(id) : undefined;
    if (!s) throw new Error('Unknown share');
    return s;
  };

  async function addPaths(paths: string[]): Promise<{ added: number; rejected: string[] }> {
    let added = 0;
    const rejected: string[] = [];
    for (const p of paths) {
      const st = await fsp.stat(p).catch(() => null);
      if (!st?.isFile()) {
        rejected.push(path.basename(p) || p);
        continue;
      }
      try {
        await manager.add(p);
        added++;
      } catch {
        rejected.push(path.basename(p));
      }
    }
    return { added, rejected };
  }

  handle('state:get', () => buildState());
  handle('shares:pick', async () => {
    const res = await dialog.showOpenDialog(win!, { title: 'Share a file', properties: ['openFile', 'multiSelections'] });
    if (!res.canceled) await addPaths(res.filePaths);
  });
  handle('shares:add', (paths: unknown) => {
    if (!Array.isArray(paths) || paths.length > 200 || !paths.every((p) => typeof p === 'string' && p.length > 0)) {
      throw new Error('Invalid paths');
    }
    return addPaths(paths);
  });
  handle('shares:remove', (id: unknown) => manager.remove(shareArg(id).id));
  handle('shares:pause', (id: unknown, paused: unknown) => manager.setPaused(shareArg(id).id, paused === true));
  handle('shares:regenerate', (id: unknown) => manager.regenerateToken(shareArg(id).id));
  handle('shares:reveal', (id: unknown) => shell.showItemInFolder(shareArg(id).path));
  handle('shares:copy', (id: unknown) => {
    const url = shareUrl(shareArg(id));
    if (url) clipboard.writeText(url);
  });
  handle('settings:set', async (patch: unknown) => {
    const p = (patch ?? {}) as Partial<Settings>;
    const next = { ...settings };
    if (p.port !== undefined) {
      if (!Number.isInteger(p.port) || p.port < 1024 || p.port > 65535) throw new Error('Invalid port');
      next.port = p.port;
    }
    if (p.interfaceName !== undefined) {
      if (p.interfaceName !== null && typeof p.interfaceName !== 'string') throw new Error('Invalid interface');
      next.interfaceName = p.interfaceName;
    }
    settings = next;
    await persist();
    await rebind(true);
  });

  // ---- window ------------------------------------------------------------------------------------
  function createWindow(): void {
    win = new BrowserWindow({
      width: 1040,
      height: 700,
      minWidth: 760,
      minHeight: 520,
      title: 'FileHop',
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181b' : '#f6f6f7',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.once('ready-to-show', () => win?.show());
    win.on('closed', () => (win = null));
    void win.loadURL(`app://${APP_HOST}/index.html`);
  }

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (e) => e.preventDefault());
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    const root = path.join(app.getAppPath(), 'dist', 'renderer');
    protocol.handle('app', (req) => {
      const file = path.normalize(path.join(root, decodeURIComponent(new URL(req.url).pathname)));
      if (!file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    if (app.isPackaged && process.platform !== 'darwin') Menu.setApplicationMenu(null);
    createWindow();
    void rebind();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    Promise.allSettled([manager.close(), server.close(), persist()]).finally(() => app.quit());
  });
}

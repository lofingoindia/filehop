import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  nativeImage,
  Tray,
  net,
  protocol,
  powerMonitor,
  safeStorage,
  session,
  shell,
  type Event,
  type IpcMainInvokeEvent,
} from 'electron';
import QRCode from 'qrcode';
import type { AppState, DesktopPanel, NetworkState, Settings, Share, ShareView, Transfer } from '../shared/types';
import { DesktopStore, isThemePreference, type ProfileProtection } from './store';
import { openProfileProtection } from './protection';
import { ShareManager } from './shares';
import { listInterfaces, pickInterface } from './network';
import { FileHopServer } from '../server/server';
import { CompanionServer } from '../server/companion';
import { DEVICE_ID, Devices } from './devices';
import { DesktopPeers } from './peers';
import { Downloads } from './downloads';
import { explainPeerError, RemoteFiles } from './remote-files';
import { pairingCode, parsePeerAddress } from './peer-protocol';
import { readShellRequest, removeOldShellRequests, shellRequestId } from './shell';

const APP_HOST = 'filehop';
const STARTUP = '--filehop-startup';
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

const initialShellRequest = shellRequestId(process.argv);
if (!app.requestSingleInstanceLock({ shellRequest: initialShellRequest })) {
  app.quit();
} else {
  const pendingInstances: Array<{ argv: string[]; data: unknown }> = [];
  const collect = (_event: Event, argv: string[], _directory: string, data: unknown) => {
    if (pendingInstances.length < 64) pendingInstances.push({ argv, data });
  };
  app.on('second-instance', collect);
  void app.whenReady().then(async () => {
    const profile = app.getPath('userData');
    const protection = await openProfileProtection(profile);
    app.off('second-instance', collect);
    main(profile, protection, pendingInstances);
  }).catch((err: unknown) => {
    console.error('FileHop startup failed:', err);
    dialog.showErrorBox('FileHop could not start', 'Close FileHop and try opening it again.');
    app.quit();
  });
}

function main(profile: string, protection: ProfileProtection, pendingInstances: Array<{ argv: string[]; data: unknown }>): void {
  let store: DesktopStore | undefined;
  let data: ReturnType<DesktopStore['load']>;
  try {
    store = new DesktopStore(path.join(profile, 'filehop.sqlite'), path.join(profile, 'filehop.json'), protection);
    data = store.load();
  } catch (err) {
    store?.close();
    app.whenReady().then(() => {
      dialog.showErrorBox('FileHop could not open its database', (err as Error).message);
      app.quit();
    });
    return;
  }
  const database = store;
  let settings: Settings = data.settings;
  const manager = new ShareManager({ persist(share, kind) {
    if (kind === 'removed') database.removeShare(share.id);
    else if (kind !== 'meta') database.saveShare(share, kind);
  } });
  const server = new FileHopServer(manager, path.join(app.getAppPath(), 'src', 'server', 'mobile'));
  server.setPaused(settings.sharingPaused);
  let companion: CompanionServer | null = null;
  let companionPort: number | null = null;
  let peers: DesktopPeers | null = null;
  let remoteFiles: RemoteFiles | null = null;
  let pairingError: string | null = null;
  let network: NetworkState = { interfaces: [], active: null, port: null, error: null };
  let win: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let autoStartError: string | null = null;
  let initialized = false;
  let activateOnReady = !process.argv.includes(STARTUP);
  const shellDirectory = path.join(process.env.LOCALAPPDATA ?? path.join(app.getPath('home'), 'AppData', 'Local'), 'FileHopShell');
  const pendingShellRequests = new Set(initialShellRequest ? [initialShellRequest] : []);
  const importingShellRequests = new Set<string>();
  const qrCache = new Map<string, string>();

  const logFailure = (error: unknown) => console.error('FileHop background operation failed:', error);
  const downloadDirectory = () => settings.downloadDirectory ?? path.join(app.getPath('downloads'), 'FileHop');
  const downloads = new Downloads(database, () => peers, downloadDirectory, logFailure);
  let downloadRecovery = Promise.resolve();
  let downloadUpdatePending = false;
  downloads.on('change', () => {
    if (downloadUpdatePending) return;
    downloadUpdatePending = true;
    setTimeout(() => {
      downloadUpdatePending = false;
      if (win && !win.isDestroyed() && !quitting) win.webContents.send('downloads', downloads.list());
    }, 125);
  });
  manager.on('update', pushState);


  // ---- network: bind to the chosen interface, follow IP changes --------------------------------
  let binding: Promise<void> = Promise.resolve();
  let quitting = false;
  function rebind(force = false): Promise<void> {
    binding = binding.catch(logFailure).then(async () => {
      if (quitting) return;
      const interfaces = listInterfaces();
      const active = pickInterface(interfaces, settings.interfaceName);
      const same =
        !force && active?.address === network.active?.address && active?.name === network.active?.name && network.port !== null && !network.error;
      network = { ...network, interfaces };
      if (same) {
        if (active && network.port && companion && !companionPort) await bindCompanion(active.address, network.port);
        return pushState();
      }
      if (!active && network.error === 'not-connected' && !force) return pushState();
      companionPort = null;
      network = { interfaces, active: null, port: null, error: null };
      pushState();
      await Promise.all([server.stop(), companion?.stop()]);
      if (!active) {
        network.error = 'not-connected';
      } else {
        try {
          network.port = await server.listen(active.address, settings.port);
          network.active = active;
          await bindCompanion(active.address, network.port);
        } catch (err) {
          network.error = (err as Error).message;
        }
      }
      pushState();
    });
    return binding;
  }
  async function bindCompanion(address: string, browserPort: number): Promise<void> {
    if (!companion) return;
    try {
      companionPort = await companion.listen(address, browserPort + 1);
      pairingError = null;
    } catch (err) {
      pairingError = 'Could not start the companion connection. Check the network and port settings.';
      logFailure(err);
    }
  }

  let lastInterfaces = '';
  let lastReachable = '';
  const interfaceTimer = setInterval(() => {
    const now = JSON.stringify(listInterfaces());
    if (now !== lastInterfaces || (network.error !== null && network.error !== 'not-connected')) {
      lastInterfaces = now;
      void rebind().catch(logFailure);
    } else if (companion && network.active && !companionPort) {
      void rebind().catch(logFailure);
    }
    const reachable = companion?.registry.list(!!companionPort).filter((device) => device.reachable)
      .map((device) => device.id).join(',') ?? '';
    if (lastReachable !== reachable) {
      lastReachable = reachable;
      pushState();
    }
  }, 3000);

  // ---- state for the renderer ------------------------------------------------------------------
  function shareUrl(s: Share): string | null {
    if (!s.linkEnabled || s.recovered || !network.active || !network.port) return null;
    return `http://${network.active.address}:${network.port}/s/${s.id}/${s.token}`;
  }

  async function qrFor(url: string): Promise<string> {
    let qr = qrCache.get(url);
    if (!qr) {
      const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: url.startsWith('filehop:') ? 4 : 0 });
      qr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      if (!url.startsWith('filehop:')) {
        if (qrCache.size > 200) qrCache.clear();
        qrCache.set(url, qr);
      }
    }
    return qr;
  }

  async function buildState(): Promise<AppState> {
    const shares = manager.list().map(async (s): Promise<ShareView> => {
      const { token: _t, statSize: _s, statMtimeMs: _m, statCtimeMs: _c, statDev: _d, statIno: _i, ...rest } = s;
      const url = shareUrl(s);
      return { ...rest, url, qr: url ? await qrFor(url) : null };
    });
    const snapshot = {
      network: { ...network }, settings,
      devices: companion?.registry.list(!!companionPort) ?? [],
      pairingError, pairingAvailable: !!companionPort,
      incomingPairing: companion?.registry.invitations.pending() ?? null,
      outgoingPairings: companion?.registry.enrollments().map(({ id, name, platform, enrollment }) => ({
        id, name, platform, expiresAt: enrollment!.expiresAt,
      })) ?? [],
      companionPort, autoStartError, downloadDirectory: downloadDirectory(),
    };
    return { ...snapshot, shares: await Promise.all(shares) };
  }

  let statePending = false;
  let stateDirty = false;
  function pushState(): void {
    stateDirty = true;
    if (statePending || quitting) return;
    statePending = true;
    setTimeout(() => {
      stateDirty = false;
      void (async () => {
        if (quitting) return;
        updateTray();
        const target = win;
        if (!target || target.isDestroyed()) return;
        const snapshot = await buildState();
        if (!quitting && target === win && !target.isDestroyed()) target.webContents.send('state', snapshot);
      })().catch(logFailure).finally(() => {
        statePending = false;
        if (stateDirty) pushState();
      });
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
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
        url?.protocol !== 'app:' || url.host !== APP_HOST) {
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
  handle('shares:audience', (id: unknown, audience: unknown, recipients: unknown) => {
    if (audience !== 'only' && audience !== 'all' && audience !== 'specific') throw new Error('Invalid audience');
    const paired = new Set(companion?.registry.list(false).map((device) => device.id));
    if (!Array.isArray(recipients) || recipients.length > 64 || !recipients.every((id) => paired.has(id))) {
      throw new Error('Choose directly paired devices.');
    }
    manager.setAudience(shareArg(id).id, audience, recipients);
  });
  handle('shares:link', (id: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid link setting');
    manager.setLinkEnabled(shareArg(id).id, enabled);
  });
  handle('shares:reveal', (id: unknown) => shell.showItemInFolder(shareArg(id).path));
  handle('shares:copy', (id: unknown) => {
    const url = shareUrl(shareArg(id));
    if (url) clipboard.writeText(url);
  });
  handle('devices:invite', async () => {
    if (!companion || !companionPort || !network.active) throw new Error('Connect this computer to your local network first.');
    const offer = companion.registry.invite(network.active.address, companionPort);
    return { qr: await qrFor(offer.url), code: offer.code, expiresAt: offer.expiresAt };
  });
  handle('devices:cancel', () => companion?.registry.cancelInvite());
  const requirePeers = () => {
    if (!peers) throw new Error('Secure device storage is unavailable.');
    return peers;
  };
  const knownId = (id: unknown) => {
    if (typeof id !== 'string' || !DEVICE_ID.test(id)) throw new Error('Unknown device');
    return id;
  };
  handle('devices:copy-code', (input: unknown) => clipboard.writeText(pairingCode(input)));
  handle('devices:approve', (id: unknown) => requirePeers().registry.invitations.approve(knownId(id)));
  handle('devices:find', () => requirePeers().scan());
  handle('devices:begin', (address: unknown, code: unknown, expected?: unknown) =>
    requirePeers().begin(parsePeerAddress(address), code, expected === undefined ? undefined : knownId(expected)));
  handle('devices:finish', (id: unknown, address?: unknown) =>
    requirePeers().finish(knownId(id), address ? parsePeerAddress(address) : undefined));
  handle('devices:withdraw', (id: unknown) => requirePeers().cancel(knownId(id)));
  handle('devices:revoke', (id: unknown) => {
    if (typeof id !== 'string' || !DEVICE_ID.test(id)) throw new Error('Unknown device');
    return companion?.registry.revoke(id);
  });
  const remote = () => {
    if (!remoteFiles) throw new Error('Secure device storage is unavailable.');
    return remoteFiles;
  };
  async function peerAction<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (err) { throw new Error(explainPeerError(err)); }
  }
  handle('remote:list', (id: unknown, address?: unknown) =>
    peerAction(() => remote().library(knownId(id), address ? parsePeerAddress(address) : undefined)));
  handle('remote:detail', (id: unknown, file: unknown) => {
    if (typeof file !== 'string') throw new Error('Unknown shared file.');
    return peerAction(() => remote().detail(knownId(id), file));
  });
  handle('remote:preview', (id: unknown, file: unknown) =>
    peerAction(() => remote().preview(knownId(id), file)));
  handle('downloads:list', () => downloads.list());
  handle('downloads:start', (id: unknown, file: unknown) => peerAction(() => downloads.start(knownId(id), file)));
  handle('downloads:choose-directory', async () => {
    const result = await dialog.showOpenDialog(win!, {
      title: 'Choose download folder', defaultPath: downloadDirectory(), properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return;
    const next = { ...settings, downloadDirectory: result.filePaths[0] };
    database.saveSettings(next);
    settings = next;
    pushState();
  });
  handle('downloads:action', async (id: unknown, action: unknown) => {
    const key = knownId(id);
    if (action === 'pause' || action === 'resume' || action === 'cancel' || action === 'forget') {
      await downloads.action(key, action);
    } else if (action === 'open' || action === 'reveal') {
      const file = await downloads.completedPath(key);
      if (action === 'reveal') shell.showItemInFolder(file);
      else {
        const error = await shell.openPath(file);
        if (error) throw new Error(error);
      }
    } else throw new Error('Unknown download action.');
  });
  handle('app:quit', () => { setImmediate(() => app.quit()); });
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
    if (p.autoStart !== undefined) {
      if (typeof p.autoStart !== 'boolean') throw new Error('Invalid auto-start setting');
      next.autoStart = p.autoStart;
    }
    if (p.sharingPaused !== undefined) {
      if (typeof p.sharingPaused !== 'boolean') throw new Error('Invalid sharing setting');
      next.sharingPaused = p.sharingPaused;
    }
    if (p.theme !== undefined) {
      if (!isThemePreference(p.theme)) throw new Error('Invalid theme');
      next.theme = p.theme;
    }
    const reconfigure = next.interfaceName !== settings.interfaceName || next.port !== settings.port;
    const themeChanged = next.theme !== settings.theme;
    database.saveSettings(next);
    settings = next;
    if (themeChanged) nativeTheme.themeSource = next.theme;
    server.setPaused(next.sharingPaused);
    pushState();
    if (p.autoStart !== undefined) reconcileAutoStart(true);
    if (reconfigure) await rebind(true);
  });

  // ---- Windows tray and login registration -----------------------------------------------------
  function reconcileAutoStart(explicit = false): void {
    if (process.platform !== 'win32' || !app.isPackaged) return;
    const launch = { path: process.execPath, args: [STARTUP] };
    try {
      const current = app.getLoginItemSettings(launch);
      if (explicit || !settings.autoStart || !current.openAtLogin) {
        app.setLoginItemSettings({ ...launch, openAtLogin: settings.autoStart, enabled: settings.autoStart });
      }
      const actual = app.getLoginItemSettings(launch);
      autoStartError = settings.autoStart && !actual.executableWillLaunchAtLogin
        ? 'Windows has disabled FileHop startup. Check Startup apps in Windows Settings.' : null;
    } catch (err) {
      autoStartError = 'FileHop could not update Windows startup.';
      logFailure(err);
    }
    pushState();
  }

  let trayStatus = '';
  function updateTray(): void {
    if (!tray || tray.isDestroyed()) return;
    const status = settings.sharingPaused ? 'Sharing paused' : network.port ? 'Sharing available' : 'Waiting for local network';
    if (trayStatus === status) return;
    trayStatus = status;
    tray.setToolTip(`FileHop · ${status}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open FileHop', click: () => showWindow() },
      { label: `View sharing status (${status})`, click: () => showWindow('sharing') },
      { label: 'Paired devices', click: () => showWindow('devices') },
      { label: 'Shared with me', click: () => showWindow('library') },
      { label: 'Downloads', click: () => showWindow('downloads') },
      { label: settings.sharingPaused ? 'Resume sharing' : 'Pause sharing', click: () => {
        const next = { ...settings, sharingPaused: !settings.sharingPaused };
        try {
          database.saveSettings(next);
          settings = next;
          server.setPaused(next.sharingPaused);
          pushState();
        } catch (err) {
          logFailure(err);
          dialog.showErrorBox('FileHop could not save sharing settings', (err as Error).message);
        }
      } },
      { label: 'Settings', click: () => showWindow('settings') },
      { type: 'separator' },
      { label: 'Quit FileHop', click: () => app.quit() },
    ]));
  }

  function showWindow(panel?: DesktopPanel): void {
    if (!initialized || quitting) { activateOnReady = true; return; }
    if (!win) createWindow();
    const target = win!;
    if (target.isMinimized()) target.restore();
    const show = () => {
      if (target.isDestroyed() || quitting) return;
      target.show();
      target.focus();
      if (panel) target.webContents.send('navigate', panel);
    };
    if (target.webContents.isLoading()) target.webContents.once('did-finish-load', show);
    else show();
  }

  // ---- window ------------------------------------------------------------------------------------
  // Match the renderer background before its stylesheet loads.
  const windowBackground = () => nativeTheme.shouldUseDarkColors ? '#0f1117' : '#f7f7fb';
  const titleBarOverlay = () => ({
    color: windowBackground(),
    symbolColor: nativeTheme.shouldUseDarkColors ? '#b2b8cc' : '#5b5b69',
    height: 44,
  });

  function createWindow(): void {
    win = new BrowserWindow({
      width: 1040,
      height: 700,
      minWidth: 760,
      minHeight: 520,
      title: 'FileHop',
      icon: path.join(app.getAppPath(), 'assets', 'filehop.png'),
      show: false,
      backgroundColor: windowBackground(),
      autoHideMenuBar: true,
      titleBarStyle: 'hidden',
      titleBarOverlay: titleBarOverlay(),
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.once('ready-to-show', () => win?.show());
    win.on('close', (event) => {
      if (quitting || !tray) return;
      event.preventDefault();
      companion?.registry.cancelInvite();
      win?.hide();
    });
    win.on('closed', () => (win = null));
    void win.loadURL(`app://${APP_HOST}/index.html`).catch(logFailure);
  }

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (e) => e.preventDefault());
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  async function importShellRequest(id: string): Promise<void> {
    if (importingShellRequests.has(id)) return;
    importingShellRequests.add(id);
    try {
      const files = await readShellRequest(shellDirectory, id);
      if (quitting) return;
      const result = await addPaths(files);
      if (!quitting && result.rejected.length && win && !win.isDestroyed()) {
        await dialog.showMessageBox(win, {
          type: 'warning', title: 'Some files could not be shared',
          message: result.rejected.length === 1 ? 'One selected file could not be opened.' : `${result.rejected.length} selected files could not be opened.`,
          detail: result.rejected.slice(0, 10).join('\n'),
        });
      }
    } catch (err) {
      logFailure(err);
      if (!quitting && win && !win.isDestroyed()) {
        void dialog.showMessageBox(win, {
          type: 'warning', title: 'FileHop could not import the selection',
          message: 'Select the files again in File Explorer and choose Share with FileHop.',
        }).catch(logFailure);
      }
    } finally { importingShellRequests.delete(id); }
  }

  function secondInstance(argv: string[], data: unknown): void {
    if (!argv.includes(STARTUP)) showWindow();
    const forwarded = data && typeof data === 'object' && 'shellRequest' in data ? data.shellRequest : null;
    const id = typeof forwarded === 'string' ? shellRequestId([`--filehop-shell=${forwarded}`]) : null;
    if (!id || quitting) return;
    if (initialized) void importShellRequest(id);
    else if (pendingShellRequests.size < 64) pendingShellRequests.add(id);
    else logFailure(new Error('Too many pending File Explorer selections.'));
  }
  app.on('second-instance', (_event, argv, _directory, data) => secondInstance(argv, data));
  for (const { argv, data } of pendingInstances) secondInstance(argv, data);

  app.whenReady().then(async () => {
    nativeTheme.themeSource = settings.theme;
    nativeTheme.on('updated', () => {
      if (!win || win.isDestroyed()) return;
      win.setBackgroundColor(windowBackground());
      if (process.platform !== 'darwin') win.setTitleBarOverlay(titleBarOverlay());
    });
    const root = path.join(app.getAppPath(), 'dist', 'renderer');
    protocol.handle('app', (req) => {
      const file = path.normalize(path.join(root, decodeURIComponent(new URL(req.url).pathname)));
      if (!file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Windows secure storage is unavailable.');
      const registry = await Devices.open(database.pairing(
        path.join(profile, 'filehop-devices'),
        (plain) => safeStorage.encryptStringAsync(plain),
        async (cipher) => (await safeStorage.decryptStringAsync(cipher)).result,
      ));
      companion = new CompanionServer(registry, manager, server, logFailure);
      peers = new DesktopPeers(registry, () => network.active && companionPort ?
        { address: network.active.address, port: companionPort } : null);
      remoteFiles = new RemoteFiles(peers);
      registry.on('pairing', pushState);
      registry.on('change', pushState);
      registry.on('removed', (id: string) => manager.forgetDevice(id));
      registry.on('revoked', (id: string) => {
        try { downloads.disconnected(id); } catch (err) { logFailure(err); }
      });
    } catch (err) {
      pairingError = 'FileHop could not open its secure pairing storage.';
      logFailure(err);
    }
    if (quitting) return;
    manager.load(database.load().shares);
    downloadRecovery = downloads.recover().catch(logFailure);
    await downloadRecovery;
    if (quitting) return;
    if (process.platform === 'win32') {
      app.setAppUserModelId('app.filehop.desktop');
      const icon = nativeImage.createFromBuffer(fs.readFileSync(path.join(app.getAppPath(), 'assets', 'filehop.png')));
      tray = new Tray(icon);
      tray.on('click', () => showWindow());
      updateTray();
      reconcileAutoStart();
    }
    initialized = true;
    if (activateOnReady || !tray) showWindow();
    const requests = [...pendingShellRequests].map(importShellRequest);
    pendingShellRequests.clear();
    if (process.platform === 'win32') {
      void Promise.allSettled(requests).then(() => removeOldShellRequests(shellDirectory)).catch(logFailure);
    }
    powerMonitor.on('resume', () => void rebind(true).catch(logFailure));
    void rebind().catch(logFailure);
  }).catch((err: unknown) => {
    logFailure(err);
    if (!quitting) {
      dialog.showErrorBox('FileHop could not start', 'Close FileHop and try opening it again.');
      app.quit();
    }
  });

  app.on('activate', () => {
    showWindow();
  });

  app.on('window-all-closed', () => {
    if (!tray && process.platform !== 'darwin') app.quit();
  });

  let shutdownReady = false;
  app.on('before-quit', (e) => {
    if (shutdownReady) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    clearInterval(interfaceTimer);
    tray?.destroy();
    tray = null;
    Promise.allSettled([manager.close(), downloads.close().then(() => downloadRecovery), binding.finally(() => Promise.allSettled([server.close(), companion?.stop(), companion?.registry.flush()]))])
      .then(() => database.close()).catch(logFailure).finally(() => {
        shutdownReady = true;
        app.quit();
      });
  });
}

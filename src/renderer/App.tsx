import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { AppState, Settings, ShareView, Transfer } from '../shared/types';
import { DevicePanel } from './DevicePanel';
import { DownloadsPanel, RemoteLibraryPanel } from './ReceivingPanels';
import { ShareDetail } from './ShareDetail';
import { ConfirmDialog, FileIcon, Icon, Logo, formatBytes, type ConfirmRequest } from './ui';

const api = window.filehop;
const themes = [
  { value: 'system', label: 'System', icon: 'monitor' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
] as const;

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const [devices, showDevices] = useState(false);
  const [settings, showSettings] = useState(false);
  const [library, showLibrary] = useState(false);
  const [downloads, showDownloads] = useState(false);
  const [sharing, showSharing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [firewallTip, setFirewallTip] = useState(() => localStorage.getItem('fh-firewall-tip') !== 'done');
  const versions = useRef(new Map<string, number>());
  const toastTimer = useRef<number>(0);

  const showToast = useCallback((text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  // Live state from the main process. A version bump gets a brief, gentle highlight.
  useEffect(() => {
    const apply = (s: AppState) => {
      const bumped: string[] = [];
      for (const sh of s.shares) {
        const prev = versions.current.get(sh.id);
        if (prev !== undefined && sh.version > prev) bumped.push(sh.id);
        versions.current.set(sh.id, sh.version);
      }
      if (bumped.length) {
        setFlashing((f) => new Set([...f, ...bumped]));
        setTimeout(() => setFlashing((f) => new Set([...f].filter((id) => !bumped.includes(id)))), 1600);
      }
      setState(s);
    };
    void api.getState().then(apply);
    const offState = api.onState(apply);
    const offTransfers = api.onTransfers(setTransfers);
    const offNavigate = api.onNavigate((panel) => {
      showDevices(panel === 'devices');
      showSettings(panel === 'settings');
      showSharing(panel === 'sharing');
      showLibrary(panel === 'library');
      showDownloads(panel === 'downloads');
    });
    return () => {
      offState();
      offTransfers();
      offNavigate();
    };
  }, []);

  // Keep a valid selection: newest share when one is added, a neighbour when one is removed.
  const shares = state?.shares ?? [];
  const known = useRef(new Set<string>());
  useEffect(() => {
    const ids = shares.map((s) => s.id);
    const added = ids.filter((id) => !known.current.has(id));
    if (known.current.size > 0 && added.length) setSelected(added[added.length - 1]);
    else if (!selected || !ids.includes(selected)) setSelected(ids[0] ?? null);
    known.current = new Set(ids);
  }, [shares, selected]);

  // Drag and drop anywhere on the window.
  const dragDepth = useRef(0);
  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = hasFiles(e) ? 'copy' : 'none';
    };
    const leave = () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const drop = async (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      const res = await api.addFiles(files);
      if (res.rejected.length) {
        showToast(
          res.rejected.length === 1
            ? `“${res.rejected[0]}” isn’t a file FileHop can share. Folders aren’t supported yet.`
            : `${res.rejected.length} items skipped. Only files can be shared, not folders.`,
        );
      }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [showToast]);

  if (!state) return <div className="app loading" />;

  const current = shares.find((s) => s.id === selected) ?? null;
  const dismissTip = () => {
    localStorage.setItem('fh-firewall-tip', 'done');
    setFirewallTip(false);
  };

  return (
    <div className={`app ${dragging ? 'dragging' : ''}`}>
      <div className="drag-strip" aria-hidden="true" style={shares.length === 0 ? { left: 0 } : undefined} />
      {shares.length === 0 ? (
        <EmptyState state={state} onDevices={() => showDevices(true)} onSettings={() => showSettings(true)}
          onLibrary={() => showLibrary(true)} onDownloads={() => showDownloads(true)} />
      ) : (
        <>
          <aside className="sidebar">
            <header className="sidebar-head">
              <span className="brand">
                <Logo size={28} />
                FileHop
              </span>
              <button className="btn primary add-btn" onClick={() => api.pickFiles()} aria-label="Add file" title="Add file">
                <Icon name="plus" size={18} />
              </button>
            </header>
            <div className="list-label">
              <span>Shared files</span>
              <span className="count">{shares.length}</span>
            </div>
            <ShareList shares={shares} selected={selected} flashing={flashing} transfers={transfers} onSelect={setSelected} />
            <p className="drop-hint">
              <Icon name="upload" size={14} /> Drop files anywhere to share them
            </p>
            <nav className="side-nav" aria-label="App">
              <button className="nav-item" onClick={() => showLibrary(true)}>
                <Icon name="folder" size={18} /> Shared with me
              </button>
              <button className="nav-item" onClick={() => showDownloads(true)}>
                <Icon name="download" size={18} /> Downloads
              </button>
              <button className="nav-item" onClick={() => showDevices(true)}>
                <Icon name="phone" size={18} /> Devices
                {state.devices.length > 0 && <span className="count">{state.devices.length}</span>}
              </button>
              <button className="nav-item" onClick={() => showSettings(true)}>
                <Icon name="settings" size={18} /> Settings
              </button>
            </nav>
            <NetworkFooter state={state} onHelp={() => setHelp(true)} />
          </aside>
          <main className="main">
            {state.settings.sharingPaused && (
              <div className="callout info">
                <Icon name="pause" size={20} />
                <div>
                  <strong>Sharing is paused</strong>
                  <p>Outgoing sharing is paused. Resume from Settings or the tray.</p>
                </div>
              </div>
            )}
            {firewallTip && navigator.userAgent.includes('Windows') && (
              <div className="callout info">
                <Icon name="alert" size={20} />
                <div>
                  <strong>Windows may ask to allow FileHop on the network</strong>
                  <p>Choose “Allow” for private networks so your phone can reach this computer. You only do this once.</p>
                </div>
                <button className="icon-btn" aria-label="Dismiss" onClick={dismissTip}>
                  <Icon name="close" size={16} />
                </button>
              </div>
            )}
            {current && (
              <ShareDetail
                key={current.id}
                share={current}
                devices={state.devices}
                network={state.network}
                transfers={transfers}
                flash={flashing.has(current.id)}
                onConfirm={setConfirm}
                onToast={showToast}
              />
            )}
          </main>
        </>
      )}

      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-inner">
            <Icon name="upload" size={32} />
            <span>Drop to add</span>
          </div>
        </div>
      )}
      {settings && <SharingSettings state={state} onClose={() => showSettings(false)} />}
      {sharing && <SharingSettings state={state} statusOnly onClose={() => showSharing(false)} />}
      {library && <RemoteLibraryPanel state={state} onClose={() => showLibrary(false)} onDownloads={() => {
        showLibrary(false);
        showDownloads(true);
      }} />}
      {downloads && <DownloadsPanel state={state} onClose={() => showDownloads(false)} />}
      {devices && <DevicePanel state={state} onClose={() => showDevices(false)} />}
      {help && <HelpPanel state={state} onClose={() => setHelp(false)} />}
      {confirm && <ConfirmDialog req={confirm} onClose={() => setConfirm(null)} />}
      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  );
}

function ShareList(props: {
  shares: ShareView[];
  selected: string | null;
  flashing: Set<string>;
  transfers: Transfer[];
  onSelect: (id: string) => void;
}) {
  const { shares, selected, flashing, transfers, onSelect } = props;
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const onKey = (e: KeyboardEvent, i: number) => {
    const next = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : -1;
    if (next < 0 || next >= shares.length) return;
    e.preventDefault();
    onSelect(shares[next].id);
    refs.current.get(shares[next].id)?.focus();
  };
  return (
    <nav className="share-list" aria-label="Shared files">
      {shares.map((s, i) => {
        const busy = transfers.some((t) => t.shareId === s.id && t.status === 'active');
        return (
          <button
            key={s.id}
            ref={(el) => {
              if (el) refs.current.set(s.id, el);
              else refs.current.delete(s.id);
            }}
            className={`share-item ${s.id === selected ? 'selected' : ''} ${flashing.has(s.id) ? 'flash' : ''}`}
            aria-current={s.id === selected ? 'true' : undefined}
            onClick={() => onSelect(s.id)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <FileIcon name={s.name} size={28} />
            <span className="share-text">
              <span className="share-name" title={s.name}>
                {s.name}
              </span>
              <span className="share-sub">
                {formatBytes(s.size)}
                <span className="badge">v{s.version}</span>
                {busy && <span className="sending">sending…</span>}
              </span>
            </span>
            <span className={`status-dot ${s.status}`} title={statusLabel(s.status)} aria-label={statusLabel(s.status)} />
          </button>
        );
      })}
    </nav>
  );
}

function statusLabel(status: ShareView['status']): string {
  return status === 'available' ? 'Available' : status === 'paused' ? 'Paused' : 'File missing';
}

type NetOption = { value: string; label: string; detail?: string; tag?: string };

function NetworkSelect({ value, options, onChange }: { value: string; options: NetOption[]; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const choose = (v: string) => { setOpen(false); if (v !== value) onChange(v); };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!open) { setOpen(true); return; }
    const i = options.findIndex((o) => o.value === value);
    const next = options[Math.min(options.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    onChange(next.value);
  };

  return (
    <div className="net-select" ref={root} onKeyDown={onKey}>
      <button type="button" className="net-trigger" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="net-value">{current.label}{current.detail && <span className="net-detail"> · {current.detail}</span>}</span>
        <Icon name="chevron" size={16} />
      </button>
      {open && (
        <ul className="net-menu" role="listbox">
          {options.map((o) => (
            <li key={o.value} role="option" aria-selected={o.value === value}>
              <button type="button" className={`net-option ${o.value === value ? 'on' : ''}`} onClick={() => choose(o.value)}>
                <span className="net-option-text">
                  <span className="net-option-name">{o.label}</span>
                  {o.detail && <span className="net-detail">{o.detail}</span>}
                </span>
                {o.tag && <span className="badge">{o.tag}</span>}
                {o.value === value && <Icon name="check" size={16} />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function NetworkFooter({ state, onHelp }: { state: AppState; onHelp: () => void }) {
  const { network, settings } = state;
  const ok = !!network.active && !!network.port;
  return (
    <footer className="net">
      <div className="net-row">
        <span className={`status-dot ${ok ? 'available' : 'missing'}`} aria-hidden="true" />
        <span className="net-label">{ok ? 'Sharing on' : 'Not sharing'}</span>
        <NetworkSelect
          value={settings.interfaceName ?? ''}
          options={[
            {
              value: '',
              label: 'Automatic',
              detail: network.active && !settings.interfaceName ? network.active.address : undefined,
            },
            ...network.interfaces.map((i) => ({
              value: i.name,
              label: i.name,
              detail: i.address,
              tag: i.virtual ? 'virtual' : undefined,
            })),
          ]}
          onChange={(value) => api.setSettings({ interfaceName: value || null })}
        />
      </div>
      {!ok && (
        <p className="net-error">
          {network.error === 'not-connected'
            ? 'This computer isn’t on a network. Connect to Wi-Fi to share.'
            : network.error ?? 'Starting…'}
        </p>
      )}
      <p className="net-note">Links are secret but not encrypted. Avoid public Wi-Fi.</p>
      <button className="text-btn" onClick={onHelp}>
        <Icon name="help" size={16} /> Phone can’t open the link?
      </button>
    </footer>
  );
}

function EmptyState({ state, onDevices, onSettings, onLibrary, onDownloads }: {
  state: AppState; onDevices: () => void; onSettings: () => void; onLibrary: () => void; onDownloads: () => void;
}) {
  const { active, port } = state.network;
  return (
    <main className="empty">
      <div className="empty-brand">
        <Logo size={36} />
        <span>FileHop</span>
      </div>
      <button className="dropzone" onClick={() => api.pickFiles()}>
        <span className="dropzone-icon">
          <Icon name="upload" size={30} />
        </span>
        <span className="dropzone-title">Drop a file here to add it</span>
        <span className="dropzone-text">
          Files start private. Choose paired devices or enable a browser link after adding a file.
        </span>
        <span className="btn primary">
          <Icon name="plus" size={16} /> Choose a file
        </span>
      </button>
      <ol className="steps">
        <li>
          <span className="step-icon"><Icon name="plus" size={18} /></span>
          <strong>Add a file</strong>
          <span>Drop it here or browse</span>
        </li>
        <li>
          <span className="step-icon"><Icon name="qr" size={18} /></span>
          <strong>Choose who can access it</strong>
          <span>Share with paired devices or enable a QR link</span>
        </li>
        <li>
          <span className="step-icon"><Icon name="save" size={18} /></span>
          <strong>Save to update</strong>
          <span>Same link, new version</span>
        </li>
      </ol>
      <div className="empty-actions">
        <button className="btn" onClick={onLibrary}><Icon name="folder" size={16} /> Shared with me</button>
        <button className="btn" onClick={onDownloads}><Icon name="download" size={16} /> Downloads</button>
        <button className="btn" onClick={onDevices}><Icon name="phone" size={16} /> Connected devices</button>
        <button className="btn" onClick={onSettings}><Icon name="settings" size={16} /> Settings</button>
      </div>
      <p className="empty-note">
        {active && port ? `Ready on ${active.name} · ${active.address}. ` : 'Waiting for a network connection. '}
        {navigator.userAgent.includes('Windows') &&
          'If Windows asks, allow FileHop on private networks so your phone can reach it.'}
      </p>
    </main>
  );
}

function SharingSettings({ state, statusOnly, onClose }: { state: AppState; statusOnly?: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const update = async (patch: Partial<Settings>) => {
    const lockCheckboxes = patch.theme === undefined;
    if (lockCheckboxes) setBusy(true);
    setError('');
    try { await api.setSettings(patch); }
    catch (err) { setError((err as Error).message); }
    finally { if (lockCheckboxes) setBusy(false); }
  };
  return (
    <dialog ref={ref} className="dialog settings" aria-labelledby="settings-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="dialog-head">
        <h2 id="settings-title">{statusOnly ? 'Sharing status' : 'Settings'}</h2>
        <button className="icon-btn" aria-label="Close" onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      {!statusOnly && (
        <fieldset className="theme-picker">
          <legend>Appearance</legend>
          <div className="theme-options">
            {themes.map(({ value, label, icon }) => (
              <label key={value} className="theme-option">
                <input
                  type="radio"
                  name="theme"
                  value={value}
                  checked={state.settings.theme === value}
                  onChange={() => void update({ theme: value })}
                />
                <Icon name={icon} size={17} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="status-card">
        <span
          className={`status-dot ${state.settings.sharingPaused ? 'paused' : state.network.port ? 'available' : 'missing'}`}
          aria-hidden="true"
        />
        <div>
          <strong>
            {state.settings.sharingPaused ? 'Sharing paused' : state.network.port ? 'Sharing available' : 'Waiting for a local network'}
          </strong>
          {state.network.active && (
            <span className="mono">{state.network.active.name} · {state.network.active.address}</span>
          )}
        </div>
      </div>
      <label className="setting-row">
        <span className="setting-text">
          <strong>Pause all sharing</strong>
          <span>Turns every link and QR code off until you resume.</span>
        </span>
        <input type="checkbox" className="switch" role="switch" checked={state.settings.sharingPaused} disabled={busy} onChange={(event) => void update({ sharingPaused: event.target.checked })} />
      </label>
      {!statusOnly && (
        <>
          <label className="setting-row">
            <span className="setting-text">
              <strong>Start with Windows</strong>
              <span>Open FileHop in the tray when you sign in.</span>
            </span>
            <input type="checkbox" className="switch" role="switch" checked={state.settings.autoStart} disabled={busy} onChange={(event) => void update({ autoStart: event.target.checked })} />
          </label>
          {state.autoStartError && <p className="form-note" role="status">{state.autoStartError}</p>}
        </>
      )}
      {error && <p className="form-note error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {!statusOnly && <button className="btn" onClick={() => void api.quit()}><Icon name="logout" size={16} /> Quit FileHop</button>}
        <button className="btn primary" onClick={onClose}>Done</button>
      </div>
    </dialog>
  );
}

function HelpPanel({ state, onClose }: { state: AppState; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const addr = state.network.active ? `${state.network.active.address}:${state.network.port ?? ''}` : null;
  return (
    <dialog ref={ref} className="dialog help" onClose={onClose} aria-labelledby="help-title">
      <div className="help-head">
        <h2 id="help-title">Phone can’t open the link?</h2>
        <button className="icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <ol className="help-list">
        <li>
          <strong>Same Wi-Fi.</strong> The phone must be on the same network as this computer
          {addr ? ` (FileHop is at ${addr})` : ''}. Mobile data won’t work.
        </li>
        <li>
          <strong>Guest networks.</strong> Many routers isolate guest Wi-Fi so devices can’t see each other. Join the
          main network instead.
        </li>
        <li>
          <strong>Windows Firewall.</strong> If you clicked “Cancel” when Windows asked, open Windows Security → Firewall
          &amp; network protection → Allow an app through firewall, and tick <em>Private</em> for FileHop. Also make
          sure your Wi-Fi is set to a private network.
        </li>
        <li>
          <strong>Wrong network adapter.</strong> If this computer has VPN or virtual adapters, pick your Wi-Fi or
          Ethernet one in the menu at the bottom left.
        </li>
      </ol>
    </dialog>
  );
}

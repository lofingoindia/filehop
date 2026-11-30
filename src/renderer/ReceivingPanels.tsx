import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AppState, DownloadAction, IncomingDownload, RemoteFile, RemotePreview } from '../shared/types';
import { FileIcon, formatBytes } from './ui';

const api = window.filehop;

function ReceivingDialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="dialog receiving-panel" aria-labelledby="receiving-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="dialog-head">
        <h2 id="receiving-title">{title}</h2>
        <button className="btn small" onClick={onClose}>Close</button>
      </div>
      {children}
    </dialog>
  );
}

export function RemoteLibraryPanel({ state, onClose, onDownloads }: {
  state: AppState; onClose: () => void; onDownloads: () => void;
}) {
  const computers = state.devices.filter((d) => d.platform === 'Windows');
  const [selectedPeer, setSelectedPeer] = useState('');
  const peer = computers.find((d) => d.id === selectedPeer) ?? computers[0];
  const peerId = peer?.id;
  const [files, setFiles] = useState<RemoteFile[]>([]);
  const [selected, setSelected] = useState('');
  const file = files.find((f) => f.id === selected);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('name');
  const [manual, setManual] = useState('');
  const [showManual, setShowManual] = useState(false);
  const [preview, setPreview] = useState<RemotePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const operation = useRef(0);

  async function load(id: string, address?: string) {
    const sequence = ++operation.current;
    setBusy(true);
    setPreview(null);
    setStatus('');
    setError('');
    try {
      const next = await api.remoteLibrary(id, address);
      if (sequence === operation.current) setFiles(next);
    } catch (err) {
      if (sequence !== operation.current) return;
      setFiles([]);
      setError((err as Error).message);
    } finally {
      if (sequence === operation.current) setBusy(false);
    }
  }

  useEffect(() => {
    setFiles([]);
    setSelected('');
    setManual('');
    setShowManual(false);
    if (peerId) void load(peerId);
    return () => { operation.current++; };
  }, [peerId]);

  async function fileAction(action: (file: RemoteFile, peerId: string) => Promise<void>) {
    if (!file || !peerId) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await action(file, peerId);
    } catch (err) {
      setPreview(null);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const shown = files.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => sort === 'updated' ? b.updatedAt - a.updatedAt : sort === 'size' ? b.size - a.size : a.name.localeCompare(b.name));

  return (
    <ReceivingDialog title="Shared with me" onClose={onClose}>
      {!peer ? <p>Pair a Windows computer to browse the files it shares with you.</p> : <>
        <div className="actions receiving-toolbar">
          <label>Paired computer <select value={peerId} disabled={busy} onChange={(e) => setSelectedPeer(e.target.value)}>
            {computers.map((d) => <option value={d.id} key={d.id}>{d.name} · {d.id.slice(-8)}</option>)}
          </select></label>
          <button className="btn" disabled={busy} onClick={() => void load(peer.id)}>Refresh library</button>
          <button className="btn" disabled={busy} onClick={() => setShowManual(!showManual)}>Use manual address</button>
          <button className="btn" onClick={onDownloads}>Downloads</button>
        </div>
        {showManual && <form className="actions" onSubmit={(event) => { event.preventDefault(); void load(peer.id, manual); }}>
          <label>Computer address <input value={manual} onChange={(e) => setManual(e.target.value)}
            placeholder="192.168.1.10:8766" required /></label>
          <button className="btn primary" disabled={busy}>Connect</button>
        </form>}
        <div className="actions receiving-toolbar">
          <label>Search <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
          <label>Sort <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="name">Name</option>
            <option value="updated">Most recently updated</option>
            <option value="size">Largest first</option>
          </select></label>
        </div>
        {busy && <p role="status">Connecting to {peer.name}…</p>}
        {error && <p role="alert">{error}</p>}
        {status && <p role="status">{status}</p>}
        {!shown.length && !busy && !error && <p>{query ? 'No matching files.' : 'This computer has no files shared with you.'}</p>}
        <div className="receiving-grid">
          <ul className="receive-files" aria-label="Remote files">
            {shown.map((item) => (
              <li key={item.id}>
                <button className={`share-item ${item.id === selected ? 'selected' : ''}`} aria-pressed={item.id === selected}
                  disabled={busy} onClick={() => { setSelected(item.id); setPreview(null); setStatus(''); setError(''); }}>
                  <FileIcon name={item.name} size={24} />
                  <span className="share-text">
                    <span className="share-name">{item.name}</span>
                    <span className="share-sub">{formatBytes(item.size)} · v{item.version}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {file && <section className="remote-detail">
            <h3>{file.name}</h3>
            <p>{formatBytes(file.size)} · Version {file.version} · {file.status}</p>
            <p>Updated {new Date(file.updatedAt).toLocaleString()}</p>
            {file.sha256 && <p className="remote-digest">SHA-256 <code>{file.sha256}</code></p>}
            <div className="actions">
              <button className="btn primary" disabled={busy || file.status !== 'available'} onClick={() => void fileAction(async (entry, id) => {
                await api.download(id, entry);
                setStatus('Download added. See Downloads to follow its progress.');
              })}>Download</button>
              {file.preview && <button className="btn" disabled={busy || file.status !== 'available'} onClick={() => void fileAction(async (entry, id) =>
                setPreview(await api.remotePreview(id, entry)))}>Preview</button>}
              <button className="btn" disabled={busy} onClick={() => void fileAction(async (entry, id) => {
                try {
                  const latest = await api.remoteDetail(id, entry.id);
                  setFiles((before) => before.map((f) => f.id === latest.id ? latest : f));
                  setPreview(null);
                  setStatus(latest.version === entry.version && latest.sha256 === entry.sha256 ?
                    'File details refreshed.' : `Version ${latest.version} is available.`);
                } catch (err) {
                  setFiles((before) => before.filter((f) => f.id !== entry.id));
                  throw err;
                }
              })}>Check for updates</button>
            </div>
            {preview && <Preview preview={preview} name={file.name} />}
          </section>}
        </div>
      </>}
    </ReceivingDialog>
  );
}

function Preview({ preview, name }: { preview: RemotePreview; name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (preview.mime === 'text/plain') return;
    const image = URL.createObjectURL(new Blob([new Uint8Array(preview.bytes).buffer], { type: preview.mime }));
    setUrl(image);
    return () => URL.revokeObjectURL(image);
  }, [preview]);
  if (preview.mime !== 'text/plain') return url ? <img className="received-preview" src={url} alt={name} /> : null;
  return <div>
    <pre className="received-preview">{new TextDecoder().decode(preview.bytes)}</pre>
    {preview.truncated && <p>Showing the first 64 KiB.</p>}
  </div>;
}

const downloadStatus: Record<IncomingDownload['status'], string> = {
  queued: 'Queued', downloading: 'Downloading', verifying: 'Verifying SHA-256', publishing: 'Saving verified file',
  paused: 'Paused', interrupted: 'Interrupted', failed: 'Failed', complete: 'Completed', missing: 'File missing', cancelled: 'Cancelled',
};

export function DownloadsPanel({ state, onClose }: { state: AppState; onClose: () => void }) {
  const [entries, setEntries] = useState<IncomingDownload[]>([]);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const unsubscribe = api.onDownloads(setEntries);
    void api.downloads().then((values) => { if (active) setEntries(values); }).catch((err: Error) => { if (active) setError(err.message); });
    return () => { active = false; unsubscribe(); };
  }, []);

  async function action(id: string, choice: DownloadAction) {
    setWorking(id);
    setError('');
    try { await api.downloadAction(id, choice); }
    catch (err) { setError((err as Error).message); }
    finally { setWorking(null); }
  }

  return (
    <ReceivingDialog title="Downloads" onClose={onClose}>
      <div className="actions receiving-toolbar">
        <span className="download-directory" title={state.downloadDirectory}>{state.downloadDirectory}</span>
        <button className="btn" onClick={() => void api.chooseDownloadDirectory().catch((err: Error) => setError(err.message))}>
          Change download folder
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!entries.length && <p>Downloads from paired Windows computers will appear here.</p>}
      <ul className="receive-downloads">
        {entries.map((entry) => {
          const active = ['queued', 'downloading', 'verifying'].includes(entry.status);
          const retry = ['paused', 'interrupted', 'failed'].includes(entry.status);
          const complete = entry.status === 'complete' || entry.status === 'missing';
          const percent = entry.size ? Math.floor(entry.bytes / entry.size * 100) : entry.status === 'complete' ? 100 : 0;
          const button = (label: string, choice: DownloadAction) =>
            <button className="btn small" disabled={working !== null} onClick={() => void action(entry.id, choice)}>{label}</button>;
          return (
            <li key={entry.id} className="receive-download">
              <h3>{entry.name}</h3>
              <p>{entry.peerName} · Version {entry.version} · {downloadStatus[entry.status]}</p>
              <p>{formatBytes(entry.bytes)} of {formatBytes(entry.size)}{entry.speed > 0 ? ` · ${formatBytes(entry.speed)}/s` : ''}</p>
              {entry.output && complete && <p className="download-directory" title={entry.output}>{entry.output}</p>}
              {entry.error && <p role="status">{entry.error}</p>}
              {entry.status === 'downloading' && <progress value={percent} max={100} aria-label={`Progress for ${entry.name}`} />}
              <div className="actions">
                {active && button('Pause', 'pause')}
                {retry && button(entry.status === 'failed' ? 'Retry' : 'Resume', 'resume')}
                {(active || retry) && button('Cancel', 'cancel')}
                {complete && button('Show in folder', 'reveal')}
                {complete && button('Open file', 'open')}
                {(complete || entry.status === 'cancelled') && button('Remove from history', 'forget')}
              </div>
            </li>
          );
        })}
      </ul>
    </ReceivingDialog>
  );
}

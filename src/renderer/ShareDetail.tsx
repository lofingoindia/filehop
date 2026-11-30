import { useState } from 'react';
import type { DeviceView, NetworkState, ShareAudience, ShareView, Transfer } from '../shared/types';
import { FileIcon, Icon, formatBytes, timeAgo, timeLeft, useNow, type ConfirmRequest } from './ui';

interface Props {
  share: ShareView;
  devices: DeviceView[];
  network: NetworkState;
  transfers: Transfer[];
  flash: boolean;
  onConfirm: (req: ConfirmRequest) => void;
  onToast: (text: string) => void;
}

export function ShareDetail({ share, devices, network, transfers, flash, onConfirm, onToast }: Props) {
  const now = useNow();
  const api = window.filehop;
  const paused = share.status === 'paused';
  const missing = share.status === 'missing';
  const [editAccess, setEditAccess] = useState(false);
  const [accessError, setAccessError] = useState('');
  const saveLink = async (enabled: boolean) => {
    setAccessError('');
    try { await api.setLinkEnabled(share.id, enabled); }
    catch (err) { setAccessError((err as Error).message); }
  };
  const mine = transfers.filter((t) => t.shareId === share.id).slice(0, 6);

  return (
    <article className="detail" aria-labelledby="detail-name">
      {missing && (
        <div className="callout warn" role="status">
          <Icon name="alert" size={20} />
          <div>
            <strong>FileHop can’t find this file</strong>
            <p>
              It was moved, renamed or deleted from <span className="path">{share.path}</span>. If you put it back,
              sharing picks up again automatically. If it lives somewhere else now, remove this share and add the file
              again.
            </p>
          </div>
        </div>
      )}

      <div className="detail-top">
        <div className={`qr-card ${paused || missing || !share.qr ? 'muted' : ''}`}>
          {share.qr ? <img src={share.qr} alt={`QR code for ${share.name}`} width={232} height={232} /> : <QrPlaceholder network={network} enabled={share.linkEnabled} />}
          {paused && share.qr && <span className="qr-overlay">Paused</span>}
        </div>

        <div className="detail-info">
          <div className="detail-title">
            <FileIcon name={share.name} size={30} />
            <h1 id="detail-name">{share.name}</h1>
          </div>
          <p className="detail-meta">
            <span className={`version-pill ${flash ? 'flash' : ''}`}>Version {share.version}</span>
            <span>updated {timeAgo(share.updatedAt, now)}</span>
          </p>
          <p className="detail-sub">
            {formatBytes(share.size)} · <span className="mono" title={share.hash}>{share.hash.slice(0, 12)}</span>
          </p>
          <p className="detail-hint">
            {share.recovered
              ? 'This share came from a backup. Check the file and choose Resume before enabling access.'
              : paused
                ? 'Sharing is paused.'
                : share.linkEnabled ? 'Scan the code with a phone camera to open the browser link.' : 'The browser link is disabled.'}
          </p>

          <div className="actions">
            <button
              className="btn primary icon-action"
              data-tip="Copy link"
              aria-label="Copy link"
              disabled={!share.url}
              onClick={async () => {
                await api.copyLink(share.id);
                onToast('Link copied');
              }}
            >
              <Icon name="copy" />
            </button>
            <button
              className="btn icon-action"
              data-tip={paused ? 'Resume sharing' : 'Pause sharing'}
              aria-label={paused ? 'Resume sharing' : 'Pause sharing'}
              onClick={() => api.setPaused(share.id, !paused)}
            >
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
            <button
              className="btn icon-action"
              data-tip="Regenerate link"
              aria-label="Regenerate link"
              disabled={!share.linkEnabled}
              onClick={() =>
                onConfirm({
                  title: 'Regenerate the link?',
                  body: 'The current link and QR code stop working right away. Anyone who has the page open will see “link expired”.',
                  confirm: 'Regenerate link',
                  onConfirm: () => api.regenerateToken(share.id),
                })
              }
            >
              <Icon name="refresh" />
            </button>
            <button
              className="btn icon-action"
              data-tip="Show in folder"
              aria-label="Show in folder"
              onClick={() => api.showInFolder(share.id)}
              disabled={missing}
            >
              <Icon name="folder" />
            </button>
            <button
              className="btn ghost-danger icon-action"
              data-tip="Remove"
              aria-label="Remove"
              onClick={() =>
                onConfirm({
                  title: `Stop sharing “${share.name}”?`,
                  body: 'The link stops working. The file itself stays where it is.',
                  confirm: 'Stop sharing',
                  danger: true,
                  onConfirm: () => api.removeShare(share.id),
                })
              }
            >
              <Icon name="trash" />
            </button>
          </div>
        </div>
      </div>

      <section className="section" aria-labelledby="access-h">
        <h2 id="access-h">Access</h2>
        <p>Paired devices · {share.audience === 'all' ? 'All paired devices, including future devices' :
          share.audience === 'specific' ? devices.filter((d) => share.recipients.includes(d.id)).map((d) => d.name).join(', ') || 'No devices selected' :
            'Only me'}</p>
        <div className="actions">
          <button className="btn" disabled={share.recovered} onClick={() => setEditAccess(!editAccess)}>
            {editAccess ? 'Close access editor' : 'Change device access'}
          </button>
          <button className="btn" disabled={share.recovered} onClick={() => {
            if (share.linkEnabled) void saveLink(false);
            else onConfirm({
              title: 'Enable a browser link?',
              body: 'Anyone on the reachable network with the link can access the file independently of device permissions. Browser links are sent over unencrypted HTTP.',
              confirm: 'Enable browser link', onConfirm: () => saveLink(true),
            });
          }}>{share.linkEnabled ? 'Disable browser link' : 'Enable browser link'}</button>
        </div>
        {share.linkEnabled && <p>Browser link enabled · Anyone on the reachable network with the link can access this file over HTTP.</p>}
        {accessError && <p role="alert">{accessError}</p>}
        {editAccess && <AccessEditor share={share} devices={devices} onSave={() => setEditAccess(false)} />}
      </section>

      <section className="section" aria-labelledby="transfers-h">
        <h2 id="transfers-h">Transfers</h2>
        <p className="section-sub">Live downloads from other devices.</p>
        {mine.length === 0 ? (
          <p className="empty-line empty-card">
            <Icon name="phone" size={18} /> No downloads yet. They show up here live.
          </p>
        ) : (
          <ul className="transfers">
            {mine.map((t) => (
              <TransferRow key={t.id} t={t} current={share.version} />
            ))}
          </ul>
        )}
      </section>

      <section className="section" aria-labelledby="history-h">
        <h2 id="history-h">Version history</h2>
        <p className="section-sub">Every time you save the file, a new version is published to the same link.</p>
        <ol className="history">
          {share.history.map((h) => (
            <li key={h.version} className={h.version === share.version ? 'current' : ''}>
              <span className="history-v">v{h.version}</span>
              <span className="mono">{h.hash.slice(0, 10)}</span>
              <span>{formatBytes(h.size)}</span>
              <span className="history-time">{timeAgo(h.time, now)}</span>
            </li>
          ))}
        </ol>
      </section>
    </article>
  );
}

function AccessEditor({ share, devices, onSave }: { share: ShareView; devices: DeviceView[]; onSave: () => void }) {
  const [mode, setMode] = useState(share.audience);
  const [recipients, setRecipients] = useState(share.recipients);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  return (
    <form className="section" onSubmit={async (event) => {
      event.preventDefault();
      setSaving(true);
      setError('');
      try {
        await window.filehop.setAudience(share.id, mode, devices.filter((d) => recipients.includes(d.id)).map((d) => d.id));
        onSave();
      } catch (err) { setError((err as Error).message); }
      finally { setSaving(false); }
    }}>
      <fieldset disabled={saving}>
        <legend>Paired-device audience</legend>
        <select aria-label="Paired-device audience" value={mode} onChange={(e) => setMode(e.target.value as ShareAudience)}>
          <option value="only">Only me</option>
          <option value="all">All paired devices, including future devices</option>
          <option value="specific">Specific devices</option>
        </select>
        {mode === 'specific' && (devices.length ? devices.map((d) => (
          <label className="setting-row" key={d.id}>
            <input type="checkbox" checked={recipients.includes(d.id)} onChange={(e) =>
              setRecipients(e.target.checked ? [...recipients, d.id] : recipients.filter((id) => id !== d.id))} />
            {d.name} · {d.platform}
          </label>
        )) : <p>Pair a device to grant access.</p>)}
        {share.linkEnabled && <p>Restricting the audience disables the current browser link. You can enable a new link afterward.</p>}
        <button className="btn primary" type="submit">Save device access</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function TransferRow({ t, current }: { t: Transfer; current: number }) {
  const pct = t.total ? Math.min(100, Math.floor((t.bytes / t.total) * 100)) : 0;
  let detail: string;
  if (t.status === 'active') {
    detail = `${formatBytes(t.bytes)} of ${formatBytes(t.total)}`;
    if (t.speed > 0) detail += ` · ${formatBytes(t.speed)}/s · ${timeLeft((t.total - t.bytes) / t.speed)}`;
  } else if (t.status === 'done') {
    detail = `Finished · ${formatBytes(t.total)}`;
  } else if (t.status === 'aborted') {
    detail = t.version < current ? 'Stopped: a new version was saved' : 'Stopped';
  } else {
    detail = `Interrupted at ${pct}%`;
  }
  return (
    <li className={`transfer ${t.status}`}>
      <div className="transfer-top">
        <span className="transfer-device">
          <Icon name="phone" size={16} /> {t.device}
          <span className="transfer-v">v{t.version}</span>
        </span>
        <span className="transfer-pct">{t.status === 'done' ? <Icon name="check" size={16} /> : `${pct}%`}</span>
      </div>
      <div className="bar-track">
        <div className="bar-fill" style={{ width: `${t.status === 'done' ? 100 : pct}%` }} />
      </div>
      <p className="transfer-detail">{detail}</p>
    </li>
  );
}

function QrPlaceholder({ network, enabled }: { network: NetworkState; enabled: boolean }) {
  const text =
    !enabled ? 'Browser link disabled' : network.error === 'not-connected'
      ? 'Connect this computer to Wi-Fi or a network cable to share.'
      : network.error
        ? `FileHop couldn’t start sharing: ${network.error}`
        : 'Starting…';
  return (
    <div className="qr-placeholder">
      <Icon name="wifi" size={28} />
      <p>{text}</p>
    </div>
  );
}

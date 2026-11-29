import type { NetworkState, ShareView, Transfer } from '../shared/types';
import { FileIcon, Icon, formatBytes, timeAgo, timeLeft, useNow, type ConfirmRequest } from './ui';

interface Props {
  share: ShareView;
  network: NetworkState;
  transfers: Transfer[];
  flash: boolean;
  onConfirm: (req: ConfirmRequest) => void;
  onToast: (text: string) => void;
  onHelp: () => void;
}

export function ShareDetail({ share, network, transfers, flash, onConfirm, onToast, onHelp }: Props) {
  const now = useNow();
  const api = window.filehop;
  const paused = share.status === 'paused';
  const missing = share.status === 'missing';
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
          {share.qr ? <img src={share.qr} alt={`QR code for ${share.name}`} width={232} height={232} /> : <QrPlaceholder network={network} />}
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
              ? 'This share came from a backup. Check the file, then choose Resume to share it again under a new link.'
              : paused
                ? 'Sharing is paused. The link and QR code work again as soon as you resume.'
                : 'Scan with your phone’s camera. Saving the file here updates it on the phone, same link.'}
          </p>

          <div className="actions">
            <button
              className="btn primary"
              disabled={!share.url}
              onClick={async () => {
                await api.copyLink(share.id);
                onToast('Link copied');
              }}
            >
              <Icon name="copy" /> Copy link
            </button>
            <button className="btn" onClick={() => api.setPaused(share.id, !paused)}>
              <Icon name={paused ? 'play' : 'pause'} /> {paused ? 'Resume' : 'Pause'}
            </button>
            <button
              className="btn"
              onClick={() =>
                onConfirm({
                  title: 'Regenerate the link?',
                  body: 'The current link and QR code stop working right away. Anyone who has the page open will see “link expired”.',
                  confirm: 'Regenerate link',
                  onConfirm: () => api.regenerateToken(share.id),
                })
              }
            >
              <Icon name="refresh" /> Regenerate link
            </button>
            <button className="btn" onClick={() => api.showInFolder(share.id)} disabled={missing}>
              <Icon name="folder" /> Show in folder
            </button>
            <button
              className="btn ghost-danger"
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
              <Icon name="trash" /> Remove
            </button>
          </div>
          <button className="text-btn" onClick={onHelp}>
            Phone can’t open the link?
          </button>
        </div>
      </div>

      <section className="section" aria-labelledby="transfers-h">
        <h2 id="transfers-h">Transfers</h2>
        {mine.length === 0 ? (
          <p className="empty-line">No downloads yet. They show up here live.</p>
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

function QrPlaceholder({ network }: { network: NetworkState }) {
  const text =
    network.error === 'not-connected'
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

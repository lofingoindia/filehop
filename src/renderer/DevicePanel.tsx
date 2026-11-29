import { useEffect, useRef, useState } from 'react';
import type { AppState, DeviceView } from '../shared/types';

export function DevicePanel({ state, onClose }: { state: AppState; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [invite, setInvite] = useState<Awaited<ReturnType<typeof window.filehop.inviteDevice>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const [revoke, setRevoke] = useState<DeviceView | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  async function generate() {
    setBusy(true);
    setError('');
    try {
      setInvite(await window.filehop.inviteDevice());
      setNow(Date.now());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function close() {
    void window.filehop.cancelInvite().catch(() => {});
    onClose();
  }

  const remaining = invite ? Math.max(0, Math.ceil((invite.expiresAt - now) / 1000)) : 0;
  const used = invite && state.devices.some((device) => device.pairedAt >= invite.expiresAt - 120_000);
  return (
    <dialog className="dialog device-panel" ref={dialog} onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="dialog-head"><h2>Connected devices</h2><button className="btn small" onClick={close}>Close</button></div>
      <p>Paired devices can browse and download files you grant them access to.</p>
      <button className="btn primary" disabled={!state.pairingAvailable || busy} onClick={() => void generate()}>
        {invite ? 'Generate new code' : 'Pair a phone'}
      </button>
      {!state.pairingAvailable && <p>{state.pairingError ?? 'Connect this computer to your local network to pair a phone.'}</p>}
      {state.network.active && state.companionPort && (
        <p>Companion address <strong>{state.network.active.address}:{state.companionPort}</strong></p>
      )}
      {!!remaining && invite && !used && state.pairingAvailable && (
        <div className="pairing-code">
          <img src={invite.qr} alt="FileHop device pairing QR code" width="240" height="240" />
          <p>Scan once with the FileHop Android app. Expires in {remaining}s.</p>
        </div>
      )}
      {used ? <p role="status">Phone paired.</p> : invite && !remaining && <p>This pairing code has expired.</p>}
      {error && <p role="alert">{error}</p>}
      {state.devices.length === 0 && <p>No paired phones yet.</p>}
      <ul className="paired-list">
        {state.devices.map((device) => (
          <li key={device.id}>
            <div>
              <strong>{device.name}</strong>
              <div>{device.platform} · {device.reachable ? 'Active recently' : 'Offline'}</div>
              <small>Paired {new Date(device.pairedAt).toLocaleString()} · Last seen {new Date(device.lastSeen).toLocaleString()}</small>
            </div>
            <details>
              <summary>File access</summary>
              {state.shares.filter((share) => !share.recovered).map((share) => {
                const allowed = share.audience === 'all' || share.recipients.includes(device.id);
                return (
                  <label className="setting-row" key={share.id}>
                    <input type="checkbox" checked={allowed} onChange={() => {
                      const current = share.audience === 'all' ? state.devices.map((d) => d.id) : share.recipients;
                      const updated = allowed ? current.filter((id) => id !== device.id) : [...current, device.id];
                      void window.filehop.setAudience(share.id, updated.length ? 'specific' : 'only', updated)
                        .catch((err: Error) => setError(err.message));
                    }} />
                    {share.name}{share.audience === 'all' ? ' · All paired devices' : ''}
                  </label>
                );
              })}
              {!state.shares.some((share) => !share.recovered) && <p>No files available to grant.</p>}
              <p>Removing access from an all-devices file limits it to the remaining paired devices. Restricting access disables its existing browser link.</p>
            </details>
            <button className="btn small" onClick={() => setRevoke(device)}>Revoke</button>
          </li>
        ))}
      </ul>
      {revoke && (
        <div role="group" aria-label="Confirm revocation">
          <p>Revoke access for {revoke.name}?</p>
          <button className="btn small" onClick={() => setRevoke(null)}>Cancel</button>{' '}
          <button className="btn small" onClick={() => {
            void window.filehop.revokeDevice(revoke.id).then(() => setRevoke(null)).catch((err: Error) => setError(err.message));
          }}>Revoke access</button>
        </div>
      )}
    </dialog>
  );
}

import { useEffect, useRef, useState } from 'react';
import type { AppState, DeviceView, NearbyDevice, PendingPairing } from '../shared/types';
import { Icon } from './ui';

export function DevicePanel({ state, onClose }: { state: AppState; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [invite, setInvite] = useState<Awaited<ReturnType<typeof window.filehop.inviteDevice>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [joining, setJoining] = useState(false);
  const [nearby, setNearby] = useState<NearbyDevice[]>([]);
  const [candidate, setCandidate] = useState('');
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [verified, setVerified] = useState<Omit<PendingPairing, 'approved' | 'approval'> | null>(null);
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
      setStatus('');
      setNow(Date.now());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (err) { setError(pairingMessage(err)); }
    finally { setBusy(false); }
  }

  function close() {
    if (busy) return;
    void window.filehop.cancelInvite().catch(() => {});
    if (verified && !state.outgoingPairings.some((p) => p.id === verified.id)) {
      void window.filehop.cancelPairing(verified.id).catch(() => {});
    }
    onClose();
  }

  function finish(id: string, endpoint?: string) {
    return act(async () => {
      try {
        const result = await window.filehop.finishPairing(id, endpoint);
        setStatus(result === 'waiting' ? 'Waiting for approval on the other computer. Choose Check pairing after they approve.' : 'Computer paired.');
      } finally { setVerified(null); }
    });
  }

  const remaining = invite ? Math.max(0, Math.ceil((invite.expiresAt - now) / 1000)) : 0;
  const used = invite && state.devices.some((device) => device.pairedAt >= invite.expiresAt - 120_000);
  const incoming = state.incomingPairing;
  return (
    <dialog className="dialog device-panel" ref={dialog} aria-labelledby="devices-title" onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="dialog-head">
        <h2 id="devices-title">Connected devices</h2>
        <button className="icon-btn" aria-label="Close" disabled={busy} onClick={close}><Icon name="close" size={16} /></button>
      </div>
      <p className="dialog-lead">Paired devices can browse and download files you grant them access to.</p>
      <section className="pair-card">
        <div className="pair-top">
          <span className="pair-icon"><Icon name="qr" size={22} /></span>
          <div className="pair-text">
            <strong>Pair a new device</strong>
            <span>Pair a phone or another Windows computer.</span>
          </div>
          <button className="btn primary" disabled={!state.pairingAvailable || busy} onClick={() => void generate()}>
            {invite && remaining && !used ? 'Generate new invitation' : 'Pair device'}
          </button>
        </div>
        <div className="actions">
          <button className="btn" disabled={!state.pairingAvailable || busy} onClick={() => {
            setJoining(true);
            void act(async () => setNearby(await window.filehop.findDevices()));
          }}>Enter a pairing code</button>
        </div>
        {!state.pairingAvailable && <p className="form-note">{state.pairingError ?? 'Connect this computer to your local network to pair a device.'}</p>}
        {state.network.active && state.companionPort && (
          <p className="pair-address">Manual address <strong className="mono">{state.network.active.address}:{state.companionPort}</strong></p>
        )}
        {!!remaining && invite && !used && !incoming && state.pairingAvailable && (
          <div className="pairing-code">
            <img src={invite.qr} alt="FileHop device pairing QR code" width="220" height="220" />
            <div>
              <p>Scan with the FileHop Android app or enter this pairing code on the other device.</p>
              <p><code className="mono">{invite.code.slice(0, 4)}-{invite.code.slice(4)}</code></p>
              <p>Expires in {remaining}s.</p>
              <button className="btn small" onClick={() => void act(async () => {
                await window.filehop.copyPairingCode(invite.code);
                setStatus('Pairing code copied.');
              })}>Copy code</button>{' '}
              <button className="btn small" onClick={() => void act(async () => {
                await window.filehop.cancelInvite();
                setInvite(null);
              })}>Cancel invitation</button>
            </div>
          </div>
        )}
      </section>
      {incoming && <section className="pair-card">
        <h3>Pair with {incoming.name}?</h3>
        <p>{incoming.platform} · <code>{incoming.id.slice(-8)}</code></p>
        <p>{incoming.approved ? 'Approved. Waiting for the other device to finish.' : 'Confirm that this is the device you want to pair.'}</p>
        {!incoming.approved && <button className="btn primary" disabled={busy} onClick={() => void act(() => window.filehop.approvePairing(incoming.approval))}>Approve pairing</button>}{' '}
        <button className="btn" disabled={busy} onClick={() => void act(async () => {
          await window.filehop.cancelInvite();
          setInvite(null);
        })}>Reject</button>
      </section>}
      {joining && !verified && (
        <form className="section" onSubmit={(event) => {
          event.preventDefault();
          const host = nearby.find((d) => `${d.address}:${d.port}` === candidate);
          void act(async () => {
            setStatus('');
            setVerified(await window.filehop.beginPairing(candidate || address, code, host?.id));
          });
        }}>
          <label>Nearby computers <select value={candidate} onChange={(e) => setCandidate(e.target.value)}>
            <option value="">Enter an address</option>
            {nearby.map((d) => <option key={`${d.id}:${d.address}:${d.port}`} value={`${d.address}:${d.port}`}>{d.name} · {d.address}:{d.port}</option>)}
          </select></label>{' '}
          <button className="btn small" type="button" disabled={busy} onClick={() => void act(async () => setNearby(await window.filehop.findDevices()))}>Refresh nearby</button>
          {!candidate && <label className="setting-row">Address <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.10:8766" required /></label>}
          <label className="setting-row">Pairing code <input value={code} onChange={(e) => setCode(e.target.value)} maxLength={16} autoComplete="off" required /></label>
          <button className="btn primary" disabled={busy} type="submit">{busy ? 'Connecting…' : 'Verify computer'}</button>
        </form>
      )}
      {verified && <section className="section">
        <h3>Pair with {verified.name}?</h3>
        <p>Verified Windows computer · <code>{verified.id.slice(-8)}</code></p>
        <button className="btn primary" disabled={busy} onClick={() => void finish(verified.id)}>Confirm pairing</button>{' '}
        <button className="btn" disabled={busy} onClick={() => void act(async () => {
          await window.filehop.cancelPairing(verified.id);
          setVerified(null);
        })}>Cancel</button>
      </section>}
      {state.outgoingPairings.map((p) => <section className="section" key={p.id}>
        <h3>{p.name}</h3>
        <p>{p.expiresAt <= now ? 'Invitation expired. Check whether this computer finished pairing before the invitation expired.' : 'Pairing awaiting completion.'}</p>
        <button className="btn" disabled={busy} onClick={() => void finish(p.id)}>Check pairing</button>{' '}
        <button className="btn" disabled={busy} onClick={() => void act(() => window.filehop.cancelPairing(p.id))}>Cancel pairing</button>
      </section>)}
      {status && <p className="form-note" role="status">{status}</p>}
      {used ? <p className="form-note ok" role="status"><Icon name="check" size={16} /> Device paired.</p> : invite && !remaining && <p className="form-note">This pairing code has expired.</p>}
      {error && <p className="form-note error" role="alert">{error}</p>}
      <div className="list-label">
        <span>Paired devices</span>
        <span className="count">{state.devices.length}</span>
      </div>
      {state.devices.length === 0 && <p className="empty-line device-empty">No paired devices yet.</p>}
      <ul className="paired-list">
        {state.devices.map((device) => (
          <li key={device.id}>
            <span className="device-avatar"><Icon name={device.platform === 'Windows' ? 'monitor' : 'phone'} size={18} /></span>
            <div className="device-text">
              <strong>{device.name}</strong>
              <span className="device-status">
                <span className={`status-dot ${device.reachable ? 'available' : 'paused'}`} aria-hidden="true" />
                {device.platform} · {device.reachable ? 'Active recently' : 'Offline'}
              </span>
              <small>Paired {new Date(device.pairedAt).toLocaleString()} · Last seen {new Date(device.lastSeen).toLocaleString()}</small>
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
            </div>
            <button className="btn small ghost-danger" onClick={() => setRevoke(device)}>Revoke</button>
          </li>
        ))}
      </ul>
      {revoke && (
        <div className="callout warn revoke-box" role="group" aria-label="Confirm revocation">
          <Icon name="alert" size={20} />
          <div>
            <strong>Revoke access for {revoke.name}?</strong>
            <p>This device will no longer be able to see or download your files.</p>
            <div className="revoke-actions">
              <button className="btn small" onClick={() => setRevoke(null)}>Cancel</button>
              <button
                className="btn small danger"
                onClick={() => {
                  void window.filehop
                    .revokeDevice(revoke.id)
                    .then(() => setRevoke(null))
                    .catch((err: Error) => setError(err.message));
                }}
              >
                Revoke access
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}

function pairingMessage(err: unknown): string {
  const message = (err as Error).message;
  if (message.includes('pairing-verification-failed')) return 'The pairing code did not match.';
  if (message.includes('identity-verification-failed')) return 'Could not verify the other device’s identity.';
  if (message.includes('invitation-unavailable')) return 'The invitation is expired, in use, or unavailable. Generate a new invitation and try again.';
  if (message.includes('already-paired')) return 'This device is already paired. Remove the existing pairing to start again.';
  if (/ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED|ENETUNREACH|network-timeout/.test(message)) return 'Could not reach the other device. Check its address, network, and firewall.';
  return message;
}

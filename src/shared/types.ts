// Types shared by the main process, preload and renderer. Types only: the
// sandboxed preload cannot load local modules at runtime.

export type ShareAudience = 'only' | 'all' | 'specific';

export type ShareStatus = 'available' | 'missing' | 'paused';

export interface VersionEntry {
  version: number;
  hash: string;
  size: number;
  time: number;
}

/** A share as persisted to disk. */
export interface Share {
  id: string;
  token: string;
  audience: ShareAudience;
  recipients: string[];
  linkEnabled: boolean;
  path: string;
  name: string;
  size: number;
  mime: string;
  version: number;
  hash: string;
  updatedAt: number;
  status: ShareStatus;
  recovered?: boolean;
  history: VersionEntry[];
  /** size and mtime at the moment `hash` was computed; used to spot unhashed edits. */
  statSize: number;
  statMtimeMs: number;
  /** Added to the snapshot on registration or revalidation of an older record. */
  statCtimeMs?: number;
  statDev?: number;
  statIno?: number;
}

export interface Settings {
  port: number;
  /** Preferred network interface name; null means "pick automatically". */
  interfaceName: string | null;
  autoStart: boolean;
  sharingPaused: boolean;
}

export interface NetInterface {
  name: string;
  address: string;
  virtual: boolean;
}

export interface NetworkState {
  interfaces: NetInterface[];
  /** Interface actually in use, or null when the machine has no usable network. */
  active: NetInterface | null;
  port: number | null;
  error: string | null;
}

/** A share as the renderer sees it. */
export interface ShareView extends Omit<Share, 'token' | 'statSize' | 'statMtimeMs' | 'statCtimeMs' | 'statDev' | 'statIno'> {
  url: string | null;
  qr: string | null;
}

export type TransferStatus = 'active' | 'done' | 'aborted' | 'interrupted';

export interface Transfer {
  id: string;
  shareId: string;
  version: number;
  device: string;
  bytes: number;
  total: number;
  /** Bytes per second, smoothed. */
  speed: number;
  startedAt: number;
  status: TransferStatus;
}

export type DevicePlatform = 'Android' | 'Windows';

export interface PeerEndpoint {
  address: string;
  port: number;
}

export interface NearbyDevice extends PeerEndpoint {
  id: string;
  name: string;
}

export interface PendingPairing {
  id: string;
  name: string;
  platform: DevicePlatform;
  expiresAt: number;
  approved: boolean;
  approval: string;
}

export interface DeviceView {
  id: string;
  name: string;
  platform: DevicePlatform;
  pairedAt: number;
  lastSeen: number;
  reachable: boolean;
}

export type DesktopPanel = 'sharing' | 'devices' | 'settings';

export interface AppState {
  shares: ShareView[];
  network: NetworkState;
  settings: Settings;
  devices: DeviceView[];
  pairingError: string | null;
  incomingPairing: PendingPairing | null;
  outgoingPairings: Array<Omit<PendingPairing, 'approved' | 'approval'>>;
  pairingAvailable: boolean;
  companionPort: number | null;
  autoStartError: string | null;
}

/** The API exposed by the preload as `window.filehop`. */
export interface FileHopApi {
  getState(): Promise<AppState>;
  pickFiles(): Promise<void>;
  addFiles(files: File[]): Promise<{ added: number; rejected: string[] }>;
  removeShare(id: string): Promise<void>;
  setPaused(id: string, paused: boolean): Promise<void>;
  regenerateToken(id: string): Promise<void>;
  setAudience(id: string, mode: ShareAudience, recipients: string[]): Promise<void>;
  setLinkEnabled(id: string, enabled: boolean): Promise<void>;
  showInFolder(id: string): Promise<void>;
  copyLink(id: string): Promise<void>;
  setSettings(patch: Partial<Settings>): Promise<void>;
  inviteDevice(): Promise<{ qr: string; code: string; expiresAt: number }>;
  approvePairing(approval: string): Promise<void>;
  copyPairingCode(code: string): Promise<void>;
  findDevices(): Promise<NearbyDevice[]>;
  beginPairing(address: string, code: string, expected?: string): Promise<Omit<PendingPairing, 'approved' | 'approval'>>;
  finishPairing(id: string, address?: string): Promise<'waiting' | 'paired'>;
  cancelPairing(id: string): Promise<void>;
  cancelInvite(): Promise<void>;
  revokeDevice(id: string): Promise<void>;
  quit(): Promise<void>;
  onNavigate(cb: (panel: DesktopPanel) => void): () => void;
  onState(cb: (state: AppState) => void): () => void;
  onTransfers(cb: (transfers: Transfer[]) => void): () => void;
}

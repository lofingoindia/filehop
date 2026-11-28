import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import type { Settings, Share } from '../shared/types';

export interface StoredData {
  settings: Settings;
  shares: Share[];
}

export const DEFAULT_SETTINGS: Settings = { port: 8765, interfaceName: null };

export function loadData(file: string): StoredData {
  try {
    const raw = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    return {
      settings: { ...DEFAULT_SETTINGS, ...raw.settings },
      shares: Array.isArray(raw.shares) ? raw.shares : [],
    };
  } catch {
    // Missing or unreadable: start fresh. Atomic writes mean a crash never leaves half a file.
    return { settings: { ...DEFAULT_SETTINGS }, shares: [] };
  }
}

/**
 * Writes JSON atomically (temp file + rename). Writes are serialized and coalesced,
 * so a burst of changes produces one write of the latest state.
 */
export class JsonStore {
  private pending: StoredData | null = null;
  private writing: Promise<void> | null = null;

  constructor(private file: string) {}

  save(data: StoredData): Promise<void> {
    this.pending = data;
    if (!this.writing) this.writing = this.drain();
    return this.writing;
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending) {
        const data = this.pending;
        this.pending = null;
        await writeAtomic(this.file, JSON.stringify(data, null, 2));
      }
    } finally {
      this.writing = null;
    }
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  // On Windows a rename can briefly fail while antivirus or the indexer holds the target.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

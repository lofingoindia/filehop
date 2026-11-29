import fs from 'node:fs/promises';
import path from 'node:path';

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_AGE = 2 * 60 * 1000;
const MAX_BYTES = 2 * 1024 * 1024;

export function shellRequestId(args: string[]): string | null {
  const matches = args.filter((arg) => arg.startsWith('--filehop-shell='));
  const id = matches[0]?.slice('--filehop-shell='.length);
  return matches.length === 1 && ID.test(id) ? id.toLowerCase() : null;
}

export function parseShellSelection(buffer: Buffer): string[] {
  if (!buffer.length || buffer.length > MAX_BYTES || buffer.length % 2) throw new Error('Invalid Explorer request.');
  const selection = buffer.toString('utf16le').split('\0');
  if (selection.pop() !== '' || selection.length > 200) throw new Error('Invalid Explorer selection.');
  for (const file of selection) {
    if (file.length >= 32768 || !path.win32.isAbsolute(file) || /[\u0000-\u001f"*<>|]/.test(file)) {
      throw new Error('Explorer supplied an invalid file path.');
    }
    const normalized = file.replaceAll('/', '\\').replace(/^\\\\\?\\(UNC\\)?/i, (_, unc) => unc ? '\\\\' : '');
    if (!/^(?:[a-z]:\\[^:]|\\\\[^.?:\\][^:\\]*\\[^:\\]+\\[^:])/i.test(normalized) || normalized.slice(2).includes(':')) {
      throw new Error('Explorer supplied an unsupported file path.');
    }
  }
  return selection;
}

export async function readShellRequest(directory: string, id: string): Promise<string[]> {
  if (!ID.test(id)) throw new Error('Invalid Explorer request ID.');
  const folder = await fs.lstat(directory);
  if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('Explorer request folder is unavailable.');
  const request = path.join(directory, id + '.request');
  const claim = path.join(directory, id + '.claim');
  const lock = await fs.open(claim, 'wx');
  try {
    const info = await fs.lstat(request);
    const age = Date.now() - info.mtimeMs;
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES || age > MAX_AGE || age < -MAX_AGE) {
      throw new Error('Explorer request expired or was invalid.');
    }
    const file = await fs.open(request, 'r');
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev ||
        opened.size !== info.size || opened.mtimeMs !== info.mtimeMs || opened.ctimeMs !== info.ctimeMs) {
        throw new Error('Explorer request changed.');
      }
      const buffer = Buffer.alloc(info.size + 1);
      let received = 0;
      while (received < buffer.length) {
        const { bytesRead } = await file.read(buffer, received, buffer.length - received, received);
        if (!bytesRead) break;
        received += bytesRead;
      }
      const complete = await file.stat();
      if (received !== info.size || complete.size !== info.size ||
        complete.mtimeMs !== info.mtimeMs || complete.ctimeMs !== info.ctimeMs) {
        throw new Error('Explorer request changed.');
      }
      return parseShellSelection(buffer.subarray(0, received));
    } finally { await file.close(); }
  } finally {
    await fs.unlink(request).catch(() => {});
    await lock.close();
    await fs.unlink(claim).catch(() => {});
  }
}

export async function removeOldShellRequests(directory: string): Promise<void> {
  const folder = await fs.lstat(directory).catch(() => null);
  if (!folder?.isDirectory() || folder.isSymbolicLink()) return;
  for (const entry of await fs.readdir(directory)) {
    const dot = entry.lastIndexOf('.');
    if (dot < 0 || !ID.test(entry.slice(0, dot)) || !['.request', '.claim'].includes(entry.slice(dot))) continue;
    const filename = path.join(directory, entry);
    const info = await fs.lstat(filename).catch(() => null);
    if (info?.isFile() && Date.now() - info.mtimeMs > MAX_AGE) await fs.unlink(filename).catch(() => {});
  }
}

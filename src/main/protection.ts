import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeStorage } from 'electron';
import type { ProfileProtection } from './store';

export async function openProfileProtection(profile: string): Promise<ProfileProtection> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Secure profile storage is unavailable.');
  await fs.mkdir(profile, { recursive: true });
  const file = path.join(profile, 'filehop-profile-key');
  let sealed: Buffer | null;
  try { sealed = await fs.readFile(file); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    sealed = null;
  }
  let key: Buffer;
  if (sealed) {
    key = Buffer.from((await safeStorage.decryptStringAsync(sealed)).result, 'base64url');
    if (key.length !== 32) throw new Error('The FileHop profile key is invalid.');
  } else {
    const existing = await fs.stat(path.join(profile, 'filehop.sqlite')).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (existing) throw new Error('The FileHop profile key is missing.');
    key = randomBytes(32);
    const encrypted = await safeStorage.encryptStringAsync(key.toString('base64url'));
    const staged = file + '.' + randomUUID() + '.tmp';
    const handle = await fs.open(staged, 'wx', 0o600);
    try {
      await handle.writeFile(encrypted);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(staged, file);
  }
  return {
    encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(value) {
      if (value.length < 28) throw new Error('Invalid protected profile record.');
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8');
    },
  };
}

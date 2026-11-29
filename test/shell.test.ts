import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseShellSelection, readShellRequest, shellRequestId } from '../src/main/shell';

const id = '0bc6b9df-4cc1-4712-8230-1cb295e87c48';
const encode = (paths: string[]) => Buffer.from(paths.join('\0') + '\0', 'utf16le');

test('Explorer selections carry Unicode, shell punctuation and extended paths as data', () => {
  const files = [String.raw`C:\Local files\Résumé & % (2).pdf`, "\\\\?\\C:\\" + 'folder\\'.repeat(55) + 'movie.mp4',
    String.raw`\\?\UNC\office\shared\report.docx`];
  assert.deepEqual(parseShellSelection(encode(files)), files);
  for (const file of ['--open=test', '../other', String.raw`\\.\pipe\anything`,
    String.raw`\\?\GLOBALROOT\Device\File`, String.raw`C:\notes.txt:hidden`]) {
    assert.throws(() => parseShellSelection(encode([file])));
  }
  assert.throws(() => parseShellSelection(Buffer.from('malformed')));
  assert.equal(shellRequestId(['--filehop-shell=' + id.toUpperCase()]), id);
  assert.equal(shellRequestId(['--filehop-shell=' + id, '--filehop-shell=' + id]), null);
});

test('Explorer requests are claimed once and stale requests are removed', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-shell-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, id + '.request');
  await fs.writeFile(file, encode([String.raw`C:\Temp\report.txt`]));
  const results = await Promise.allSettled([readShellRequest(directory, id), readShellRequest(directory, id)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  await fs.writeFile(file, encode([String.raw`C:\Temp\report.txt`]));
  const old = new Date(Date.now() - 3 * 60_000);
  await fs.utimes(file, old, old);
  await assert.rejects(readShellRequest(directory, id), /expired/);
  await fs.writeFile(file, encode([String.raw`C:\Temp\report.txt`]));
  const future = new Date(Date.now() + 3 * 60_000);
  await fs.utimes(file, future, future);
  await assert.rejects(readShellRequest(directory, id), /expired/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('Explorer reads a complete UTF-16 selection across short filesystem reads', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-shell-short-read-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, id + '.request');
  const selected = [String.raw`C:\Temp\Résumé.pdf`, String.raw`C:\Temp\another file.txt`];
  await fs.writeFile(file, encode(selected));
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args);
    if (args[0] === file) {
      const realRead = handle.read.bind(handle);
      t.mock.method(handle, 'read', (buffer: Buffer, offset: number, length: number, position: number) =>
        realRead(buffer, offset, Math.min(length, 9), position));
    }
    return handle;
  });
  assert.deepEqual(await readShellRequest(directory, id), selected);
});

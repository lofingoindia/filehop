// Disposable fixture for the Android emulator integration test. Build the desktop first.
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Devices } = require('../out/src/main/devices');
const { ShareManager } = require('../out/src/main/shares');
const { FileHopServer } = require('../out/src/server/server');
const { CompanionServer } = require('../out/src/server/companion');

async function main() {
  const configPath = process.argv[2];
  const emulatorHost = process.argv[3] ?? '10.0.2.2';
  if (!configPath) throw new Error('Usage: node test/android-fixture.cjs <test-config-path> [android-visible-ip]');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-android-fixture-'));
  const first = await desktop('Résumé A.txt', base);
  const second = await desktop('Notes B.txt', base);
  const large = path.join(base, 'Interrupted.bin');
  await fs.writeFile(large, Buffer.alloc(4 * 1024 * 1024, 19));
  const resumable = await second.manager.add(large);
  second.manager.setAudience(resumable.id, 'all', []);
  let disconnect = true;
  let resumed = false;
  let holdNext = false;
  let held = null;
  let onHeld;
  const serve = second.browser.file.bind(second.browser);
  second.browser.file = (req, res, share, ...other) => {
    if (share.id === resumable.id && holdNext) {
      holdNext = false;
      res.once('close', () => { if (held === res) held = null; });
      const write = res.write.bind(res);
      let prefix = false;
      res.write = (...args) => {
        if (prefix) return false;
        prefix = true;
        write(...args);
        held = res;
        onHeld?.();
        return false;
      };
    } else if (share.id === resumable.id && disconnect) {
      disconnect = false;
      const write = res.write.bind(res);
      let prefix = false;
      res.write = (...args) => {
        if (prefix) return false;
        prefix = true;
        const done = write(...args);
        setTimeout(() => res.destroy(), 150);
        return done;
      };
    } else if (share.id === resumable.id && /^bytes=[1-9][0-9]*-$/.test(req.headers.range ?? '')) {
      resumed = true;
    }
    return serve(req, res, share, ...other);
  };
  const administrator = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') return res.writeHead(405).end();
      if (req.url === '/invite/first' || req.url === '/invite/second') {
        const host = req.url === '/invite/first' ? first : second;
        const invite = host.devices.invite(emulatorHost, host.port);
        const response = JSON.stringify({
          url: invite.url,
          code: invite.code,
        });
        return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(response);
      } else if (req.url === '/update') {
        await fs.writeFile(first.file, 'updated by the integration test\n');
        first.manager.schedule(first.share.id, 0);
        await first.manager.idle();
      } else if (req.url === '/assert-resume') {
        if (!resumed) return res.writeHead(409).end();
      } else if (req.url === '/hold-next') {
        holdNext = true;
      } else if (req.url === '/await-held') {
        if (!held) await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Transfer did not reach the fixture')), 20000);
          onHeld = () => { clearTimeout(timeout); onHeld = undefined; resolve(); };
        });
      } else if (req.url === '/revoke') {
        for (const device of first.devices.list(true)) await first.devices.revoke(device.id);
      } else if (req.url === '/move-second') {
        await second.api.stop();
        second.port = await second.api.listen('127.0.0.1', 0, false);
        res.setHeader('X-Test-Companion-Port', second.port);
      } else return res.writeHead(404).end();
      res.writeHead(204).end();
    } catch (error) { console.error(error); res.writeHead(500).end(); }
  });
  await new Promise((resolve) => administrator.listen(0, '127.0.0.1', resolve));
  await fs.writeFile(configPath, JSON.stringify({
    FILEHOP_TEST_LINK: `http://${emulatorHost}:${first.legacyPort}/s/${first.share.id}/${first.share.token}`,
    FILEHOP_TEST_FIXTURE: `http://${emulatorHost}:${administrator.address().port}`,
  }));
  console.log('Disposable FileHop fixtures are ready.');
  let stopping = false;
  const close = async () => {
    if (stopping) return;
    stopping = true;
    administrator.close();
    await Promise.all([first, second].map(async (desktop) => {
      await desktop.api.stop();
      await desktop.browser.close();
      await desktop.manager.close();
    }));
    await fs.rm(base, { recursive: true, force: true });
    await fs.rm(configPath, { force: true });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

async function desktop(name, dir) {
  const devices = await Devices.open({ load: async () => null, save: async () => {} });
  devices.on('pairing', () => {
    if (devices.invitations.pending()?.approved === false) void devices.invitations.approve().catch(console.error);
  });
  const manager = new ShareManager({ stableIntervalMs: 25, sweepMs: 0 });
  const browser = new FileHopServer(manager, path.join(__dirname, '../src/server/mobile'));
  const api = new CompanionServer(devices, manager, browser, console.error);
  const file = path.join(dir, name);
  await fs.writeFile(file, 'a verified FileHop download\n');
  const share = await manager.add(file);
  manager.setAudience(share.id, 'all', []);
  manager.setLinkEnabled(share.id, true);
  const port = await api.listen('127.0.0.1', 0, false);
  const legacyPort = await browser.listen('127.0.0.1', 0);
  return { devices, manager, browser, api, share, file, port, legacyPort };
}
main().catch((err) => { console.error(err); process.exitCode = 1; });

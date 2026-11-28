# FileHop

Share a file from your computer to your phone over the same Wi-Fi. Pick a file, scan the QR code, and the file opens in
the phone's normal browser, ready to view or download. Nothing to install on the phone, no internet or server needed.

When you save the file again, FileHop publishes a new version under the **same link and QR code**. The phone shows
"New version available" and updates with one tap.

## Use it from a phone

1. Start FileHop and drop a file on the window, or click **Add file**. Any file type works, including APKs and EXEs.
2. Make sure the phone is on the **same Wi-Fi** as the computer.
3. Scan the QR code with the phone's camera and open the link.
4. Tap **Download**, or **View** for images, PDFs, text, audio and video.

Controls on the desktop:

- **Pause** stops access temporarily. **Regenerate link** makes a new QR code, and the old one stops working at once.
- **Remove** stops sharing. The file itself is never touched.
- The menu at the bottom left picks which network adapter to share on. Automatic skips VPN, Docker, WSL and VM adapters.

Links carry a long secret token but travel as plain HTTP. That's fine on your home network. Avoid sharing on public Wi-Fi.

## Phone can't open the link?

- **Same network:** the phone must be on the same Wi-Fi as the computer, not on mobile data.
- **Guest Wi-Fi:** many routers isolate guest networks so devices can't reach each other. Use the main network.
- **Windows Firewall:** the first time FileHop starts sharing, Windows asks whether to allow it. Choose **Allow** for
  **private networks**. If you dismissed the prompt, open *Windows Security → Firewall & network protection → Allow an
  app through firewall*, find FileHop (or `electron.exe` when running from source) and tick **Private**. Also make sure
  your Wi-Fi connection is set to *Private* in Windows network settings, not *Public*.
- **Wrong adapter:** if the address at the bottom left doesn't look like your home network's (often `192.168.x.x`), pick
  your Wi-Fi or Ethernet adapter in the menu at the bottom left.
- **Port in use:** FileHop uses port 8765 and moves to the next free port if that one is taken. The QR code always
  has the right one.

## Develop

Requires Node.js 22+ (tested with Node 24) on Windows, macOS or Linux.

```sh
npm install
npm run dev      # build everything, then launch the app
npm start        # launch again without rebuilding
npm test         # unit tests: change detection, tokens, Range handling, the server
```

There's no hot reload. After editing renderer code, run `npm run build:renderer` and press Ctrl+R in the window.
Main-process changes need `npm run build:main` and a restart.

## Build the Windows installer

```sh
npm run dist
```

This writes `release/FileHop Setup <version>.exe`, an NSIS installer that installs per user and lets you choose the
install folder. The installer is unsigned, so Windows SmartScreen will warn the first time it runs.

## How it works

| Path | What it does |
| --- | --- |
| `src/main/index.ts` | Electron lifecycle, window, IPC handlers, network binding and QR codes |
| `src/main/shares.ts` | Shares, SHA-256 versioning, directory watching |
| `src/main/store.ts` | Persists shares and settings to `filehop.json` in the userData folder (atomic temp-file + rename) |
| `src/main/network.ts` | Picks the most likely Wi-Fi/LAN IPv4 adapter |
| `src/preload/preload.ts` | The small typed `window.filehop` API (the sandboxed preload can only use `electron`) |
| `src/renderer/` | React desktop UI (built by Vite, served from a custom `app://` scheme under a strict CSP) |
| `src/server/server.ts` | HTTP server: phone page, metadata, downloads with Range/ETag, Server-Sent Events |
| `src/server/mobile/` | The phone page: plain HTML, CSS and JS, about 30 KB, no external requests |
| `src/shared/types.ts` | Types shared across processes |

- **Versions follow content, not timestamps.** FileHop watches each file's *folder*, because editors that save by writing
  a temp file and renaming it break a watcher attached to the file itself. After about 700 ms of quiet it waits until size
  and mtime stop changing, hashes the file with a stream, and bumps the version only if the SHA-256 differs. Files are
  re-hashed at startup, so edits made while FileHop was closed show up as new versions. A cheap stat sweep every
  10 seconds catches anything the OS watcher misses.
- **No mixed files.** If a file changes while a phone is downloading it, that transfer is cut off (the browser sees an
  incomplete download, never a spliced one), and both sides are told a new version is coming.
- **Requests never name files.** URLs look like `/s/<share id>/<token>`. The id is only a lookup key, the token is
  compared in constant time, and a wrong or revoked token gets the same "link expired" response as an unknown id.

## Contributing

Issues and pull requests are welcome at [github.com/lofingoindia/filehop](https://github.com/lofingoindia/filehop).
Please run `npm test` and `npm run build` before opening a pull request, and keep changes within the spirit of the
project: small, local-network only, no accounts, no servers.

## License

[MIT](LICENSE) © 2026 Lofingo India

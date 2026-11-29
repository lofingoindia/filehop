# FileHop

FileHop shares explicitly selected files from a Windows computer to phones on the same local network. Keep a phone paired to browse the computer’s shared library, or share a single file with a QR code that opens in a browser. The desktop publishes new versions under the same file link when you save.

## Pair an Android phone

1. Connect the computer and phone to the same Wi-Fi or Ethernet network. On the desktop, open **Connected devices** and choose **Pair a phone**.
2. Open FileHop for Android, tap **Scan QR**, and scan the pairing code. FileHop pairs automatically while the code is valid. Each code lasts two minutes and connects one phone.
3. Open the computer under **Computers**. You can search, filter, and sort its shared files, open file details, check for updates, preview, and download.

One computer can pair with several phones, and a phone can remember several computers. Pairings persist when either app closes or the computer goes offline. The desktop shows when a phone last made an authenticated request. On Android, refresh **Computers** or reopen a library to reconnect.

Use **Revoke** in desktop **Connected devices** to end that phone’s protected access. **Remove computer** on Android forgets the local pairing. Removing a pairing or revoking access leaves any previously downloaded copies on the phone.

## Share an individual file

Add or drop a file into FileHop and scan its file QR with a phone camera or with **Scan QR** in the Android app. The browser can preview supported images, PDFs, text, audio, and video. The Android app previews supported images up to 12 MB, the first page of PDFs up to 12 MB, and the first 64 KB of text. Use a compatible Android app to open downloaded media. Individual file QRs never create a pairing.

Use **Pause** or **Remove** to make a file unavailable. **Regenerate link** replaces its individual QR and invalidates the previous link. Paired devices continue to use the share’s library entry until sharing is paused or the share is removed.

## Android downloads

Open **Downloads** to see progress, speed, file size, source, timestamps, and errors. You can pause, resume, retry, or cancel. Completed files go to **Downloads / FileHop** and are visible to Android file managers. Use **Open**, **Share**, **Export to…**, or **Delete** from the download’s menu. Android’s document picker handles optional export.

FileHop resumes a partial download against the original version and strong ETag and verifies SHA-256 before making the file visible in Downloads. If the source changed, open the newest version and start a new download. Partial files and transfer records persist locally. Cancel deletes the partial file. Android may stop background execution on a reboot, a force-stop, or under system resource limits. Reopen **Downloads** and resume an interrupted transfer when both devices are reachable.

FileHop requires Android 10 or newer. Android 14 and newer use user-initiated data transfer jobs, and Android 10–13 use a foreground transfer service. Allow camera access to scan QR codes and notifications to see background progress. The scanner also accepts a FileHop link entered manually. Managed downloads and exports use scoped storage and require no broad file access permission. The app targets SDK 36 and uses Android’s local network compatibility grant on Android 17. The QR scanner bundles the ML Kit barcode engine for offline use.

## Windows tray and Explorer

Closing the FileHop window keeps sharing active in the system tray. Use the tray to reopen FileHop, view sharing status, manage phones, pause or resume all sharing, open Settings, or quit. A packaged FileHop starts in the tray at Windows sign-in by default. Turn this off in **FileHop settings** or manage the startup item in Windows.

**Share with FileHop** is a Windows 11 primary context-menu command for file selections. It uses a registered x64 sparse identity package. Select one or more files in Explorer and invoke the command to add them through the running desktop app or start FileHop on demand. FileHop reuses existing shares for the same file.

### Develop and register the Explorer command

Install the Windows SDK and Visual Studio Build Tools with the Desktop development with C++ workload. For local testing on a machine with Windows Developer Mode available:

```powershell
npm run build
npx electron-builder --win --x64 --dir --config.win.signAndEditExecutable=false
powershell.exe -NoProfile -File windows/shell/Build-Shell.ps1 -OutputDirectory out/windows-shell
powershell.exe -NoProfile -File windows/shell/Register-Shell.ps1 -FileHopDirectory release/win-unpacked -Manifest out/windows-shell/package/AppxManifest.xml
```

Open Explorer and right-click an ordinary file. If Explorer cached the old registrations, reopen Explorer or sign out and in to reload the menu. Run the following to remove the development registration and before changing its external application directory.

```powershell
powershell.exe -NoProfile -File windows/shell/Register-Shell.ps1 -Unregister
```

The existing NSIS installer can register a supplied, trusted sparse package and unregister it during removal. If your deployment has one, stage `FileHop.Shell.msix` and the matching contents of `package/FileHopShell` in `resources/FileHopShell` before building the installer. Windows must trust the supplied package’s publisher. The local build procedure above produces an unsigned development package. [Microsoft Explorer integration](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/integrate-packaged-app-with-file-explorer) · [Microsoft external package registration](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps)

## Networking and security

- FileHop binds private IPv4 on the selected LAN adapter. Automatic mode skips virtual-only adapters. The original browser listener starts at port 8765, with a nearby-port fallback. The companion listener defaults to the next port and advertises its actual address and port over DNS-SD.
- Android verifies the desktop’s TLS public key from the pairing QR before sending the one-time code or any device credential. Windows protects the desktop key and registry through Electron safeStorage. Android encrypts credentials with Android Keystore. The desktop stores a SHA-256 digest per phone. Protected endpoints expose only registered shares and their public metadata.
- An individual file link uses plain HTTP with a share-specific secret in its path. Others on the same network can observe an unencrypted connection. Use pairing for file access over encrypted transport.
- If a computer goes offline, check that the phone and computer are on the same private network and that Windows Firewall permits FileHop on private networks. Guest isolation or multicast filtering can block connections or discovery. If DNS-SD fails after an address change, use **Connect by address** in the Android library with the address shown in desktop **Connected devices**. FileHop still verifies the original paired key.

## Develop

Use Node.js 24+, the project’s locked npm dependencies, and Flutter 3.47.7 or a compatible SDK with Dart 3.13.5. Install an Android SDK compatible with Flutter’s compile SDK and Windows SDK tools for Explorer work.

```powershell
npm ci
npm test
npm run build
npm start

Set-Location android_companion
flutter pub get
flutter analyze
flutter test
flutter build apk --debug
flutter run
```

After a renderer edit, rebuild with `npm run build:renderer` and reload the FileHop window. Main-process edits require `npm run build:main` and a restart. During development, the Windows startup registry is managed only by a packaged build.

The Electron main process owns the ShareManager, device registry, and listeners. The React renderer uses the isolated preload API. The browser viewer and Android companion share the same file metadata, version, and streaming implementation. The Flutter UI uses Android platform channels for credential storage, networking, and transfers. The Explorer command forwards a one-time request to the existing ShareManager. See the [implementation and verification ledger](docs/android-companion-implementation.md).

## License

[MIT](LICENSE) © 2026 Lofingo India

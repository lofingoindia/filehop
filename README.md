# FileHop

FileHop shares explicitly selected files on a private local network. Two Windows computers can pair and each browse or download the files the other grants access to. FileHop for Android can browse, preview, and download from paired Windows computers. An individual QR link can open a shared file in a browser without installing FileHop.

## Pair a device

1. On the host computer, open **Paired devices** and choose **Pair device**. The invitation shows a QR and a seven-character code and expires after two minutes.
2. On another Windows computer, choose **Enter a pairing code**, select the nearby host, or enter its address and port. On Android, use **Scan QR** or the **Enter pairing code** button.
3. Review the indicated identity on both devices and confirm. If Windows shows **Check pairing**, use it after the host approves. The QR and the manual code belong to a single invitation.

Pair each additional device separately. A device can see only its direct relationships and the files each owner grants it. A Windows computer may receive files from its peers without forwarding those peers' libraries or sharing its downloaded copies.

Open **Paired devices** to manage access, see the peer platform and last authenticated activity, or revoke a relationship. Revocation ends access and applicable transfers. The recipient keeps completed copies. Android’s **Remove computer** forgets the local pairing. Use **Revoke** on the host to end the phone’s access there.

## Control access to a file

Add or drop a file into FileHop, or use **Share with FileHop** in Windows Explorer. New files start with **Only me** and the browser link disabled. Under **Access**, choose **Specific devices** to select directly paired Windows and Android devices or **All paired devices** to include current and future direct pairings. The **File access** section for each paired device lets you manage its local grants while it is offline.

Permissions stay with the file when its contents change. FileHop keeps the share ID and version metadata. View and download the latest available version. Version history records the digest and other metadata for previous versions.

Choose **Enable browser link** to create an individual QR and URL. Anyone on the reachable LAN with that link can access the file over unencrypted HTTP. Link access is independent of the paired-device audience. Reducing the paired audience disables the current browser link. Re-enabling or regenerating a link creates a new token. Under **Settings** or the Windows tray menu you can pause all sharing.

## Receive files on Windows

Open **Shared with me** and select a paired Windows computer. Search or sort its library, inspect file details, preview text or supported raster images, and check for a newer version. If the computer moved and discovery is unavailable, use **Use manual address** with the address shown on the other computer. FileHop verifies its remembered identity.

**Downloads** shows the source, version, status, progress and speed. Pause, resume, retry, or cancel from that view. Completed files go to **Downloads/FileHop** by default. Choose **Change download folder** for future transfers. The destination needs a filesystem that supports hard links, such as NTFS. Partial files remain in a separate staging folder until SHA-256 verification. Publishing chooses an unused filename. Completed files can be opened, revealed in Explorer, or removed from the FileHop history.

If a source changes, refresh its library and choose the new version. A transfer resumes only against the selected version and matching strong ETag. A download interrupted by shutdown or a network change can be resumed from **Downloads** once the source is reachable.

## Android downloads

Open **Downloads** to see progress, speed, file size, source, timestamps, and errors. You can pause, resume, retry, or cancel. Completed files go to **Downloads / FileHop** and are visible to Android file managers. Use **Open**, **Share**, **Export to…**, or **Delete** from the download’s menu. Android’s document picker handles optional export.

FileHop resumes a partial download against the original version and strong ETag and verifies SHA-256 before making the file visible in Downloads. If the source changed, open the newest version and start a new download. Partial files and transfer records persist locally. Cancel deletes the partial file. Android may stop background execution on a reboot, a force-stop, or under system resource limits. Reopen **Downloads** and resume an interrupted transfer when both devices are reachable.

FileHop requires Android 10 or newer. Android 14 and newer use user-initiated data transfer jobs, and Android 10–13 use a foreground transfer service. Allow camera access to scan QR codes and notifications to see background progress. The scanner also accepts a FileHop link entered manually. Managed downloads and exports use scoped storage and require no broad file access permission. The app targets SDK 36 and uses Android’s local network compatibility grant on Android 17. The QR scanner bundles the ML Kit barcode engine for offline use.

## Windows tray and Explorer

Closing the FileHop window keeps sharing active in the system tray. Use the tray to reopen FileHop, view sharing status, manage paired devices, pause or resume all sharing, open Settings, or quit. A packaged FileHop starts in the tray at Windows sign-in by default. Turn this off in **FileHop settings** or manage the startup item in Windows.

**Share with FileHop** is a Windows 11 primary context-menu command for file selections. It uses a registered x64 sparse identity package. Select one or more files in Explorer and invoke the command to add private file registrations through the running desktop app or start FileHop on demand. FileHop reuses existing shares for the same file.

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

## Networking, security and upgrades

- FileHop listens on the selected private IPv4 adapter. Browser links default to port 8765. The paired HTTPS listener defaults to the next port and advertises its actual endpoint through DNS-SD. Guest isolation, multicast filtering, and Windows Firewall can prevent discovery or access. Pairing and reconnecting both support manual address entry.
- The QR carries a full SHA-256 TLS public-key pin. Manual pairing uses SPAKE2 to authenticate the temporary code and bind the identities and TLS pin. Discovery supplies only endpoint hints. Windows peers use separate high-entropy credentials in each direction. The file server checks authorization for lists, metadata, previews, and byte ranges, and closes affected active transfers when access ends.
- The desktop stores settings, source references, version history, trust, grants and incoming downloads in SQLite. Electron safeStorage protects TLS private keys, browser tokens and outbound credentials. Android uses one native SQLite store with Keystore-backed encryption for identities, pairings and transfer sources.
- Upgrades import valid credentials, share IDs, settings, versions and transfer references. Legacy desktop shares retain valid browser links and the specific devices that could previously access them. Files recovered from desktop fallback data require local review. Native Android jobs retain the same partial files and MediaStore references. An upgraded desktop requires local approval for an older Android app scanning its QR. The upgraded Android app can still use the pinned QR flow on an older desktop.
- Keep the current application profile when backing up or upgrading. Both platforms preserve their migration evidence and block automatic restoration from stale legacy data. SafeStorage and Keystore depend on the original OS account or Android app installation.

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

# With a disposable emulator or device attached
Set-Location android
.\gradlew.bat connectedDebugAndroidTest
```

For the Flutter companion integration test, start `node test/android-fixture.cjs <test-config-path>` from the repository root after building the desktop. Run `flutter test integration_test/companion_test.dart --no-uninstall --dart-define-from-file=<test-config-path>` from `android_companion` with a disposable emulator. The fixture includes QR pairing, a manual pairing code, file updates, revocation and transfer interruptions. Then run `flutter test integration_test/persistence_test.dart` on the same emulator to check the saved pairings and download records after the app restarts.

On a software emulator that exceeds the pairing deadline while computing the manual proof, add `--dart-define=FILEHOP_TEST_QR_ONLY=true` to exercise transfers after two QR enrollments. Run the default test on an accelerated emulator or phone to cover manual enrollment through Android.

After a renderer edit, rebuild with `npm run build:renderer` and reload the FileHop window. Main-process edits require `npm run build:main` and a restart. During development, the Windows startup registry is managed only by a packaged build.

The Electron main process owns the ShareManager, device registry, and listeners. The React renderer uses the isolated preload API. The browser viewer and Android companion share the same file metadata, version, and streaming implementation. The Flutter UI uses Android platform channels for credential storage, networking, and transfers. The Explorer command forwards a one-time request to the existing ShareManager. See the [current implementation and verification ledger](docs/direct-device-sharing-ledger.md). The [Android companion implementation ledger](docs/android-companion-implementation.md) records the original companion work.

## License

[MIT](LICENSE) © 2026 Lofingo India

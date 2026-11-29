# FileHop Android companion implementation

| Area | Decision and verification |
| --- | --- |
| Registration and streaming | Per-canonical-path concurrent registration and descriptor-based stable hashing. The browser and Android APIs share version preconditions, strong ETags, byte ranges, and cancellation on share changes. Tests reproduced duplicate registration and stale version serving before the fixes. Overlapping range tests verify unique bytes and completion. |
| Persistence and bind recovery | Migrate existing shares and settings on load, preserve usable records and damaged sources, retry the latest pending snapshot after failed writes, revalidate all snapshots before serving. Tests cover primary corruption, retry after an I/O failure, adapter selection, and real socket port conflicts. |
| Pairing and library | Publish only the bound HTTPS endpoint through DNS-SD. A two-minute one-use code authorizes an Android-proposed credential. Windows stores its digest and protects the registry and TLS key with safeStorage. Android verifies the TLS key before credentials are sent. The HTTPS tests cover concurrent use, expiry, authorization, versioned range reads, restart, and independent revocation. |
| Android | Flutter UI with bundled QR scanning and native Keystore, DNS-SD, TLS, MediaStore, and transfers. Android 17 emulator exercised pairing two desktops, wrong-key refusal, individual file access, preview, stale-version rejection, verified completion, resume from a partial transfer, and independent revocation. A separate test confirmed the pairings and completed and failed history after an emulator reboot. |
| Windows | Built the x64 unpacked desktop, DLL, and sparse MSIX. Windows accepted loose registration and removal. A direct packaged COM test activated the command, launched FileHop, imported two files including a Unicode filename, and forwarded a repeat selection without duplicates. The packaged Electron smoke test covered startup registration and disabling, close-to-tray, second-instance restore, explicit quit, and settings persistence. |

## Run the Android integration tests

Build the desktop first. Run the fixture in one terminal and keep it running. Use a fresh Android emulator app profile and grant the FileHop notification permission for the transfer assertions.

```powershell
npm run build:main
$config = Join-Path $env:TEMP 'filehop-android-fixture.json'
node test/android-fixture.cjs $config
```

From `android_companion` in a second terminal:

```powershell
$config = Join-Path $env:TEMP 'filehop-android-fixture.json'
flutter test integration_test/companion_test.dart -d emulator-5554 --dart-define-from-file=$config --no-uninstall
adb -s emulator-5554 reboot
# After the emulator has finished booting:
flutter test integration_test/persistence_test.dart -d emulator-5554 --no-uninstall
```

The integration fixture binds loopback on the host and uses the Android emulator’s `10.0.2.2` alias. Its temporary configuration contains short-lived test QR codes. Close the fixture after the test. The fixture only shares generated files and its control endpoints only mutate those files and fixture devices.

## Platform qualification

The final Windows primary-menu visual check ended when Computer Use was stopped. The COM registration and command path were exercised directly. Physical-camera scanning, real LAN rediscovery after an IP change, Android 10–13 transfer service execution, and Windows sign-in and sleep/resume remain unqualified. The NSIS installer and signed deployment are outside the local verification scope.

## Platform and dependency references

- [Android data transfer jobs](https://developer.android.com/develop/background-work/background-tasks/uidt), [scoped storage and MediaStore](https://developer.android.com/training/data-storage/shared/media), [local network permission](https://developer.android.com/privacy-and-security/local-network-permission), and [Keystore](https://developer.android.com/privacy-and-security/keystore).
- [Electron app API](https://www.electronjs.org/docs/latest/api/app), [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage), [Microsoft Explorer registration](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/integrate-packaged-app-with-file-explorer), and [HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html).
- Desktop additions use [Ciao](https://github.com/homebridge/ciao) and [selfsigned](https://github.com/jfromaniello/selfsigned), both MIT. Android uses [mobile_scanner](https://pub.dev/packages/mobile_scanner) under BSD-3-Clause with bundled offline ML Kit barcode scanning, and [OkHttp](https://github.com/square/okhttp) under Apache-2.0.

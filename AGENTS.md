# FileHop — guide for coding agents

FileHop shares files from a Windows computer to phones on the same Wi-Fi/LAN. It has two apps that talk to each other:

| App | Where | Stack |
| --- | --- | --- |
| **Desktop** (Windows, tray app) | `src/`, `windows/` | Electron + React + TypeScript, Vite renderer |
| **Android companion** | `android_companion/` | Flutter (Dart) UI + Kotlin native bridge |

See `README.md` for product behaviour and `docs/` for the Android design/hardening notes.

## Commands

Desktop (run from the repo root, Node.js 24+):

```powershell
npm ci
npm test              # compiles main process, runs node:test suites in test/
npm run build         # main + renderer
npm start             # run Electron
npm run build:renderer   # after renderer (src/renderer) edits
npm run build:main       # after main-process edits, then restart
```

Android companion (Flutter 3.47.7 / Dart 3.13.5):

```powershell
Set-Location android_companion
flutter pub get
flutter analyze        # must stay clean
flutter test test      # unit + widget tests
flutter build apk --debug   # also compiles the Kotlin side
flutter run
```

## Layout

- `src/main/` Electron main process: shares, devices/pairing, network, store, Windows shell integration.
- `src/server/` HTTP/HTTPS servers (browser listener + companion API).
- `src/renderer/` React UI (`App.tsx`, `ShareDetail.tsx`, `DevicePanel.tsx`, `ui.tsx`, `styles.css`).
- `src/shared/types.ts` types shared by main and renderer.
- `android_companion/lib/` Flutter UI and logic (`viewer.dart`, `computer_picker.dart`, `demo.dart` and the shared widgets exist on the `apps-ui-redesign` branch only until it is merged):
  - `main.dart` home (computer picker, library, file details, settings)
  - `protocol.dart` models and the `FileHop` method-channel client
  - `downloads.dart` Downloads tab
  - `viewer.dart` in-app viewers (image, PDF, text/JSON/CSV, XLSX, DOCX, video/audio)
  - `computer_picker.dart`, `widgets.dart` shared UI (theme, skeletons, glass nav bar)
  - `demo.dart` fake data for reviewing UI without a computer (see below)
- `android_companion/android/app/src/main/kotlin/app/filehop/companion/` Kotlin: `MainActivity.kt` (channel handlers), `Connection.kt` (pairing/network), `Downloads.kt` (managed downloads in MediaStore), `Vault.kt`, `Discovery.kt`.
- `test/` desktop tests; `android_companion/test/` Flutter tests.

## Conventions

- Keep the Android UI on the shared theme in `widgets.dart` (`buildTheme`); reuse `IconBadge`, `StatusPill`, `Notice`, `EmptyState`, `HeaderAction`, and the skeleton widgets instead of ad-hoc styles.
- Loading states use **skeletons** (`SkeletonList`, `SkeletonDetail`, `SkeletonPreview`), not spinners or top progress bars. Real progress (a download) may use a progress bar.
- Header controls share one size (`headerControl` = 44). Page titles with a description use `PageTitle` in the app bar.
- Dart/Flutter calls the native side only through `FileHop` in `protocol.dart`; add a method there and a handler in `MainActivity.kt` together.
- Selected computer is persisted with `shared_preferences` under the key `selected_computer`.
- Never log or display pairing codes, credentials or share secrets.
- Run `flutter analyze` and `flutter test test` (Android) or `npm test` (desktop) before committing.

## Demo data

`android_companion/lib/demo.dart` has `const bool demoMode`. When `true` the Android app uses in-memory sample computers, files and downloads instead of the real native bridge. **It must be `false` for any real build or release.**

## Git workflow

- `main` is the stable branch. Do not merge UI redesign work into `main` until the owner asks.
- UI redesign of both apps (Android now, desktop next) lives on the **`apps-ui-redesign`** branch.
- Do not commit secrets, `.env` files, or build output (`out/`, `dist/`, `release/`, `build/`).

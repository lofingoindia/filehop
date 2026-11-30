# Direct device sharing implementation ledger

Baseline is `ecb5bb5` on `main`. Work is isolated on `feat/direct-device-sharing`.

| Order | Task | Dependency | Status |
| --- | --- | --- | --- |
| 1 | Move desktop settings, shares, versions and the protected registry to SQLite | Existing JSON recovery and device validation | Passed |
| 2 | Enforce share and link policy on all desktop serving paths and expose policy controls | Desktop store | Passed |
| 3 | Add authenticated invitations, direct reciprocal Windows trust and endpoint discovery | Registry and serving policy | Passed |
| 4 | Move Android native records to SQLite and integrate unified pairing | Pairing protocol | Migration and restart passed, Android manual-code timing unverified |
| 5 | Add the Windows remote library and persistent verified downloads | Direct trust and serving policy | Passed |
| 6 | Verify integration, compatibility and packaging, document behavior, and open the PR | All preceding tasks | Partial qualification, draft PR open |

## Desktop storage

Electron 45.5.0 reports Node 24.22.3 with SQLite 3.54.1 in the installed Linux runtime. The built-in SQLite module avoids the ABI and packaging dependencies of a native add-on. Use WAL with FULL synchronization for durable policy and revocation commits, explicit write transactions and foreign keys. Keep source files on disk and the local TLS key in a safeStorage-encrypted blob. The migration uses the legacy validated primary registry only. JSON recovery can retain inactive shares for local review but rotates their links. Existing source records are retained outside the active persistence paths after the database commits.

References

- [Node 24 SQLite API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)
- [SQLite WAL durability](https://www.sqlite.org/wal.html)
- [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

## Share and link authorization

SQLite holds stable share audiences and a device foreign key for each explicit grant. It fills legacy grants only from the validated registry, and foreign-key cascades remove the grants on revocation. The HTTPS API filters before pagination and rechecks authorization after opening the file. Active HTTP streams, event subscriptions and range requests follow the same access decisions. Reducing the audience invalidates the active browser link. Legacy primary shares preserve their existing link tokens, recovered shares stay inactive, and new shares start private.

All 42 desktop regression tests and the desktop build passed. They exercised unauthenticated and unauthorized requests, ranges, share and device revocation, live browser events, migration and revoked-device re-pairing. A disposable Electron renderer session exercised the audience editor and browser-link disable and confirmation actions.

- [SQLite foreign-key actions](https://www.sqlite.org/foreignkeys.html#fk_actions)
- [RFC 9111 caching](https://www.rfc-editor.org/rfc/rfc9111.html)

Desktop storage and share authorization passed on the available Linux Electron runtime. Windows-specific verification remains in task 6.

## Direct device pairing and LAN recovery

Manual pairing implements the RFC 9382 P-256 ciphersuite. Curve operations use the pinned noble-curves library. The masked exchange authenticates the protocol roles, host certificate pin, device IDs, platform and names. Discovery carries public hints. The TLS client verifies the exact SPKI before any credential exchange. Invitations expire after two minutes, have a 12-attempt SPAKE2 budget, and share a single reservation across QR and manual entry. Host approval is bound to the current invitation. Windows uses separate random bearer credentials in each direction. Outbound credentials and interrupted enrollments are protected with safeStorage. An interrupted joiner stays inactive until a verified host acknowledges the commit or accepts its newly established credential.

Existing Android QR clients can use the existing QR data and HTTPS route. The Windows host approves the identified phone before persisting authorization. The upgraded Android client will use the explicit confirmation flow with the same QR.

The RFC Appendix B known-answer test and 46 desktop regression tests passed. Tests verified two-way session and library access, direct trust across three TLS endpoints, rejection of a mismatched SPKI and direction, restricted attempts, stale invitation handling, and restart recovery. Two disposable Electron windows completed both UI approvals using a manually entered address. A real Ciao advertisement resolved through the new DNS-SD browser on the selected private interface. Binding the browser to the interface address alone missed multicast traffic in testing, so the socket binds for reception and selects the interface for multicast membership and sends.

- [RFC 9382 SPAKE2](https://www.rfc-editor.org/rfc/rfc9382.html)
- [RFC 6763 DNS-Based Service Discovery](https://www.rfc-editor.org/rfc/rfc6763.html)
- [noble-curves review and implementation](https://github.com/paulmillr/noble-curves)
- [multicast-dns interface and socket options](https://github.com/mafintosh/multicast-dns)

Desktop pairing passed its protocol and renderer checks. Upgraded Android interoperability and Windows platform qualification remain in tasks 4 and 6.

## Native Android SQLite and unified pairing

Android uses SQLiteOpenHelper and parameterized native Android APIs. Room would require a new runtime and compiler integration for the existing Kotlin and Android Gradle Plugin versions. The job and foreground-service layers can open the same native store with the Flutter UI inactive. A service worker performs the first database open.

The upgrade creates tables and imports the legacy registry and downloads in one SQLite transaction. The existing Keystore key decrypts the legacy registry, and each computer is re-encrypted with record-specific associated data. Existing encrypted device identity and download source bytes retain their original associated data. Partial filenames, MediaStore URIs and download IDs are preserved. A durable migration marker prevents reimporting old records if the live database is lost. Unreadable protected registry data aborts migration, and database corruption leaves the original files available for recovery. Preferences are read only for the one-time import.

The handset uses the same P-256 SPAKE2 transcript and scrypt parameters for manual codes, with Bouncy Castle's curve operations. The existing QR works with pinning. New hosts require both local confirmations, while a pinned older host can still complete its original QR exchange after phone confirmation. Discovery continues to use Android NSD.

Flutter 3.47.7 with Dart 3.13.5 reported no analysis issues. Four Flutter protocol and widget tests passed, including the manual verification and confirmation flow. Standalone Kotlin compilation succeeded against Android API 36, Flutter's embedding and the actual library JARs. The Kotlin SPAKE2 code matched the RFC Appendix B vector and the desktop's scrypt-derived scalar. Native Android migration tests and the QR/manual companion integration test are present. Gradle APK and emulator execution were still underway at this milestone. The available host lacks KVM and the forced software emulator had yet to connect to adb.

- [Android SQLiteOpenHelper](https://developer.android.com/reference/android/database/sqlite/SQLiteOpenHelper)
- [Room overview](https://developer.android.com/training/data-storage/room)
- [Android Keystore](https://developer.android.com/privacy-and-security/keystore)
- [Bouncy Castle Java](https://www.bouncycastle.org/download/bouncy-castle-java/)

## Windows receiving

The isolated Electron main process pulls from directly paired computers through their pinned HTTPS sessions. The remote view exposes search, sorting, details, version refresh and bounded text or raster-image previews. The downloader records the peer, selected version and digest, destination, durable state and output in SQLite. Partial bytes stay under the selected destination in a staging folder. Resumed ranges must match the selected ETag, length and range. Final verification streams SHA-256 over the staged file and publishes the verified file with a no-overwrite hard link. Destination filesystems must support hard links.

The targeted suite reproduced a file-handle stall after a successful transfer. Independent verification reads and automatic closure of the flushed writer fixed it. The 51-test desktop suite passed, including interrupted 14 MiB transfer recovery across SQLite restart, permission revocation, corruption retry, collision preservation and recovery after publication. Two disposable Electron windows completed pairing, granted one device access, browsed and previewed the file, and completed a verified download. Physical Windows and packaging remain in final qualification.

- [HTTP range requests and validators](https://www.rfc-editor.org/rfc/rfc9110.html)
- [Windows filename rules](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file)
- [Node filesystem API](https://nodejs.org/docs/latest-v24.x/api/fs.html)

## Integrated review

The final review identified plaintext browser bearer tokens as credentials to protect. The desktop now seals browser tokens with Electron safeStorage and binds each encrypted token to its share ID. Legacy share snapshots are archived as protected data after migration. A profile marker blocks automatic recreation from legacy files when an initialized database goes missing. Tests inspect the SQLite WAL and legacy archive for raw tokens, verify valid link retention, confirm missing-database handling, and verify revocation remains durable.

The full desktop regression suite passed all 51 tests and the production TypeScript and renderer builds passed. The Windows x64 unpacked Electron bundle built successfully on Linux. The build skipped code signing, resource editing, and the optional sparse Explorer package. Physical Windows behavior and signed installer qualification remain open.

The final profile startup uses the asynchronous safeStorage API to unlock the local protection key. Share tokens and archived JSON use authenticated AES-GCM protection with that key. A disposable Electron profile verified startup, retention of migrated link behavior and subsequent link changes through the renderer. The desktop regression and production build passed again. The Android integration fixture issues invitations at test time so a slow build does not consume their two-minute validity.

## Platform qualification

- The final Windows x64 ASAR includes the profile-key protection, SQLite store, downloader, browser viewer, SPAKE2 dependency, and DNS-SD browser. A disposable Electron peer rediscovered the host after it moved its HTTPS listener to a new port and verified the original TLS key.
- Linux produced the unpacked Windows x64 app. NSIS required a working Wine installation and could not finish here. Physical Windows, Explorer registration, and signed installer testing remain open.
- The Android debug application and instrumentation APKs built with Flutter 3.47.7, JDK 21, and compile SDK 36. The app builds include all supported ABIs and an x86_64-only test variant.
- On an Android 14 AOSP Test Device emulator, all three native instrumentation tests passed. They exercised the actual Android Keystore, SQLite rollback and retry after failed decryption, identity and pairing migration, partial-file and MediaStore reference preservation, rejection of stale imports, and the RFC 9382 vector. The emulator's network-stack crash interrupted the first install. The existing installed app and smaller test APK allowed the native suite to run after the system recovered.
- The Kotlin implementation also completed a live manual-code pairing against the desktop HTTPS server in a standalone JVM harness. It verified the host proof and confirmed that the desktop withheld authorization until host approval.
- The software emulator rejected a mismatched TLS pin and completed QR pairing. Its manual proof exceeded the two-minute lifetime even with fresh invitations and precompiled Android bytecode. The default integration test still uses a manual code. A test-only two-QR option can exercise the transfer workflow on the same emulator.
- The two-QR test passed both enrollments, authorized preview and browser-link metadata. The download stayed queued because Android's `NETWORK_TYPE_ANY` requires validated internet. `dumpsys jobscheduler` showed the connectivity constraint unsatisfied while direct private-network HTTPS worked. The transfer job now requests an Android network without requiring validated internet. [Android JobInfo source](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-14.0.0_r1/apex/jobscheduler/framework/java/android/app/job/JobInfo.java)
- On the same network, the fixed job verified and published the file through MediaStore. The runtime rejected the outdated version and the revoked pairing. A deliberate disconnect left 256 KiB in the Android transfer record. The host observed a subsequent nonzero byte range and the transfer completed all 4 MiB. The first interrupted-transfer assertion had timed out before the emulator reported the saved prefix, so the fixture and test allow additional time for the corresponding scheduler events.
- The Flutter persistence test passed after a force-stop and reinstall of the debug test entry point over the same app data. It found both saved pairings, both verified MediaStore downloads, and the failed stale-version record. A read-only SQLite query confirmed both completed byte counts.
- The repeated two-QR run reached explicit pause and resume. The pause retained the stored prefix. The emulator exceeded the test's 35-second completion wait, then finished all 4 MiB. The fixture independently confirmed the nonzero range request. The integration test now allows 75 seconds for download completion.
- A focused Android integration run on the same paired profile passed cancellation of a held HTTPS stream, deletion of the cancelled record, and reconnection to the original TLS identity at a new port. These checks completed the transfer scenario across local runs. The single combined Android test hit emulator timing limits, and physical Windows, Explorer registration, signed installer testing, and manual-code timing on an Android device remain open.

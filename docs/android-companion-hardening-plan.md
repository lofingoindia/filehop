# FileHop hardening remediation plan

Derived from the [phase-one audit](android-companion-hardening-audit.md) at `3e7bacd47b112acb8c75b79ace1d64d7fcd1354c`. Keep the existing ShareManager, the shared stream path, the paired protocol, and native Android job types. Each step records evidence when complete.

| Order and findings | Outcome, boundary and dependency | Regression and acceptance | Status |
| --- | --- | --- | --- |
| 1. Versioned file delivery and share checks (FH-01, FH-05, FH-12–14) | Give browser-selected files the same version and SHA-256 preconditions as native transfers. Keep registered-ID routing, HTTP range compatibility and direct legacy links. Count completed response ranges. Skip watcher rehashes on a matching validated snapshot. | Stale selection and resumed range reject. Unversioned clients and matching 206 still work. Truncated responses never complete. Unusual filename extension serves safely. Empty text previews and downloads work. Recheck a same-size edit and measure saved I/O. | PASS |
| 2. Android download ownership and recovery (FH-07–09) | Keep state and file creation linearized against cancellation. Make foreground handoff lease-aware and ignore stale job callbacks. Parse each history row independently and recheck a missing output. Depends on step 1 for the available file protocol. | Reproduce interrupted, paused, cancelled, verifiable and unavailable outputs. Verify a replaced lease cannot interrupt a new worker, and malformed history leaves valid rows visible. Assert completion after MediaStore publication. | PARTIAL |
| 3. Desktop pairing and Android discovery (FH-02, FH-06, FH-10–11, FH-15) | Recover unambiguous desktop and Android rows without reviving ambiguous credentials. Pairing retries must honor cancellation. Use scoped NSD results and address updates guarded against concurrent replacement. Retain Ciao retry and manual fallback. | Regress pairing save failure/cancellation, durable revocation and key stability. Verify one phone with multiple desktops, stale/pinned endpoint behavior, wrong pin, and remove while a session is in flight where fixture support permits. Confirm LAN protocol on lab before any discovery qualification. | PARTIAL |
| 4. Desktop lifecycle and Windows handoff (FH-03–04, FH-16) | Serialize the transition from saved preferences to listener and OS registration. Coalesce state builds and surface rejected Explorer requests. Keep close-to-tray, normal quit, startup visibility, bounded scope and UTF-16 identity handoff. | Simulate failed persistent settings and retry, guarded state publication and Windows parsing/claiming. Build COM/MSIX, exercise isolated Electron cold/warm, tray, and explicit quit where available. | PARTIAL |
| 5. Qualification and pull request | Run complete desktop, Flutter, and native regressions. Verify test fixture cleanup, review the branch, push and open against main. | Report separately physical camera, actual changed-IP multicast, older Android service, sign-in/resume, primary menu, and trusted installed path. Use a draft if significant qualifications remain open. | PARTIAL |

Confirmed environmental constraints include API 37-only emulator images, an existing companion installation that must keep its data, and no trusted sparse package. Use a disposable Android application ID. No new release, signing, CI or installer pipeline is required to address the code findings.

## Step 1 result

**PASS at the automated HTTP and share boundary.** Four new test cases cover stale digest/range, empty text and unusual MIME, a closed response, and redundant hashing. `npm test` passed 37 tests and `node --check src/server/mobile/app.js` passed. The deployed browser UI and filesystem mutation without a stat change remain outside the evidence.

## Step 2 result

**PARTIAL across native targets.** The API 37 integration and malformed-history process-restart checks passed. The older foreground-service path compiles and its ownership transition is corrected. API 29–33 runtime qualification requires a different system image or device. The integration fixture now exercises cancellation while the desktop holds a partial response and verifies the cancelled row can be deleted.

## Step 3 result

**PARTIAL across network conditions.** Desktop registry, offer persistence and two-device regression tests passed. The API 37 integration confirmed wrong-pin refusal, separate credentials, revocation, and reconnecting to a moved listener by explicit address and port. The type-compatible Ciao withdrawal and retry ownership were verified against the installed package. Physical multicast rediscovery and actual adapter changes are unverified.

## Step 4 result

**PARTIAL across Windows integration.** Both desktop builds, 39 tests, and isolated Electron lifecycle, failure recovery, and cold/warm handoff checks passed. The native DLL/MSIX build passed independently. Visual primary-menu invocation, real sign-in and sleep/resume, and trusted installed identity remain existing platform qualifications.

## Step 4 follow-up from final review (FH-17)

Recover fallback share records into the existing paused workflow, rotate legacy tokens, and withhold recovered shares from the paired catalog until local reactivation. Preserve the recovery status across restart. Test against a corrupted primary plus an older backup and verify paired listings and browser link behavior. Status pending.

FH-17 **PASS**. The new store test covers valid primary links, fallback token rotation, and persistence of the paused review flag. The paired HTTPS regression confirms a recovered share is hidden until local resume. The targeted active-response revocation regression also passed.

## Step 2 follow-up from final review (FH-18)

Contain failure while recording failed or interrupted native transfers. Stop the owned worker even if the preferences write fails, finish the Android callback, and let subsequent history reads reconcile the last durable state. Acceptance is native compilation and transfer regressions, with a storage-failure injection needed for full runtime qualification. Status partial pending final verification.

## Step 4 Windows handoff follow-up (FH-19)

Exclude the single shared FileHop request inbox from MSIX write virtualization. Re-run the loose registration, native COM launch, and unpackaged request-reader test on a clean first-use inbox. Standard signed installation, trusted package identity, and primary Explorer menu display require separate qualification. Status pending retest.

## Final disposition

- FH-18 is fixed. The normal APK build and final API 33 and 37 integrations passed. Fault injection for disk-full preference writes remains open.
- FH-19 passed after the inbox-only virtualization exclusion. The baseline redirected the real COM request into package-private AppData. The rebuilt package passed native invocation and normal reader verification on two paths. The temporary registration was removed.
- Qualification is **PARTIAL**. The complete desktop suite, Chromium and Electron smoke, APK build, API 33 foreground service, API 33 reboot recovery, API 37 user-initiated scheduling with denied notifications, and Windows loose COM handoff passed. Signed installation, Explorer primary-menu visuals, actual Windows sign-in and sleep/resume, physical Android camera, API 29–32, and real LAN rediscovery remain open. The branch is prepared for a draft PR targeting `main`.

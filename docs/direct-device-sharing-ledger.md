# Direct device sharing implementation ledger

Baseline is `ecb5bb5` on `main`. Work is isolated on `feat/direct-device-sharing`.

| Order | Task | Dependency | Status |
| --- | --- | --- | --- |
| 1 | Move desktop settings, shares, versions and the protected registry to SQLite | Existing JSON recovery and device validation | Passed |
| 2 | Enforce share and link policy on all desktop serving paths and expose policy controls | Desktop store | Passed |
| 3 | Add authenticated invitations, direct reciprocal Windows trust and endpoint discovery | Registry and serving policy | Passed |
| 4 | Move Android native records to SQLite and integrate unified pairing | Pairing protocol | In progress |
| 5 | Add the Windows remote library and persistent verified downloads | Direct trust and serving policy | Pending |
| 6 | Verify integration, compatibility and packaging, document behavior, and open the PR | All preceding tasks | Pending |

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

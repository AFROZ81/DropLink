# DropLink Security and Testing

- **Revision:** 0.1
- **Created:** 2026-12-22
- **Status:** Phase 12 repository publication was developer-confirmed complete at 437f646ca1498db12c5bc1cc29b73dbce4b42cff. Production security verification and final release review remain pending.

## 1. Scope and status

This document records the Phase 12 security, reliability, compatibility and testing evidence for the implemented DropLink application. It consolidates evidence for M.0–M.7 and the M.8.1 investigation. Controls described below are implemented only where source inspection supports that claim; verification status is stated separately. M.8.3 local regression and developer-reported dependency audits passed. The developer confirmed M.8.4 commit 437f646ca1498db12c5bc1cc29b73dbce4b42cff was pushed, local and remote hashes matched, and the working tree was clean at Phase 12 closure. This does not establish deployment or close production-dependent security gates.

## 2. Verification methodology

Evidence categories are not interchangeable:

| Category | What it establishes | What it does not establish |
|---|---|---|
| Source inspection | Current code structure and explicit guards/configuration | Runtime behavior or deployment behavior by itself |
| Automated unit testing | Deterministic component, validation and state behavior | Browser/network behavior unless actually exercised |
| Automated integration testing | Local HTTP, SignalR, lifecycle and logging behavior through test hosts | Public infrastructure or production configuration |
| Controlled VM/DOM testing | Actual worker source or rendered React DOM under controlled APIs | Equivalence to browser service workers, visual contrast or assistive technology |
| Isolated performance measurement | The measured operation under the stated harness and machine | Production HTTP latency, browser throughput or host capacity |
| Developer-confirmed browser acceptance | The developer-reported checks on their local browser setup | Independently executed tests, unreported versions, physical-device or production behavior |
| Production verification | Deployed transport, host, proxy, logs and resource behavior | Not available in this report |
| Unverified/pending | Evidence not available or not yet run | Must not be inferred from implementation or a related test |

M.8.3 local automated test results were collected on 2026-12-22 and are recorded in Section 7. Debug and Release executions represent repeated configurations of the same unique tests.

## 3. Security architecture

DropLink uses anonymous temporary sessions. A six-digit pairing code is a discovery identifier, not an authentication credential. The creator explicitly approves a pending participant; the receiver explicitly consents to each transfer. Participants use separate opaque credentials. A short-lived, single-use connection ticket authorizes the exact SignalR WebSocket connection. Protected HTTP and SignalR operations check current credentials, membership, permission, resource association and lifecycle state.

REST and SignalR form the coordination/signaling control plane. File, text and link content moves between browsers over the WebRTC DataChannel after consent and readiness. The receiver validates content and the sender waits for the correlated receiver acknowledgement before reporting successful completion. The backend coordinates participant-reported outcomes; it does not carry or inspect individual content chunks and cannot independently prove peer receipt or assembly.

Backend session and transfer coordination state is temporary, bounded and in memory on one instance. There is no permanent server-side content store or transfer history. A restart invalidates active session state. The architecture does not establish independent peer identity, anonymity, protection from a compromised endpoint/backend, or additional application-layer end-to-end encryption. Network peers and providers may observe connection metadata.

## 4. Implemented controls and evidence locations

| Control | Implementation evidence | Test evidence |
|---|---|---|
| Pairing codes, expiry and pending reservation | `backend/src/DropLink.Infrastructure/Sessions/`; `backend/src/DropLink.Core/Sessions/`; `backend/src/DropLink.Api/Sessions/` | `SessionCreationAndJoiningTests.cs`, `SessionLifecycleTests.cs`, `HttpSecurityTests.cs` |
| Participant authentication and scoped authorization | `backend/src/DropLink.Api/Sessions/`; session manager and credential services under Core/Infrastructure | `ConnectionSecurityTests.cs`, `HttpSecurityTests.cs`, `SessionSignalingTests.cs` |
| Connection-ticket lifecycle and exact WebSocket origin checks | `backend/src/DropLink.Api/RealTime/`; `backend/src/DropLink.Api/Sessions/` | `ConnectionSecurityTests.cs`, `SessionSignalingTests.cs` |
| Signaling type, size, negotiation, identity and lifecycle bounds | `SessionHub.cs`, `SessionSignalingRelay.cs`, `SessionNotificationPublisher.cs` | `SessionSignalingTests.cs`, `sessionRealtimeContracts.test.ts`, `sessionRealtimeClient.test.ts` |
| Receiver consent and transfer authorization | `backend/src/DropLink.Api/Sessions/`; `frontend/src/features/transfer/` | `TransferApiTests.cs`, `TransferPanel.test.tsx`, `transferCoordinator.test.ts` |
| File, text, link, filename and binary-frame validation | `backend/src/DropLink.Core/Sessions/TransferModels.cs`; `frontend/src/features/transfer/engine/`, `protocol/`, `model/` | `fileReceiver.test.ts`, `fileSender.test.ts`, `binaryFrameCodec.test.ts`, content-validation and transfer-coordinator suites |
| Transfer limits and backpressure | `transferProtocolConstants.ts`, `dataChannelTransport.ts`, sender/receiver and coordinator modules | Transfer engine, protocol and coordinator suites; receiver limits include 100 MiB per file, 16 KiB chunk payload and bounded chunk/frame/control counts |
| Completion acknowledgement, cancellation, expiry and cleanup | `backend/src/DropLink.Core/Sessions/`; `backend/src/DropLink.Api/Sessions/SessionCleanupService.cs`; `frontend/src/features/transfer/` | Transfer lifecycle, notification, hosting and coordinator suites |
| HTTP request limiting | `backend/src/DropLink.Api/Sessions/HttpSecurityRegistration.cs` | `HttpSecurityTests.cs`, `TransferApiTests.cs`, `SessionHostingTests.cs` |
| Sensitive-data logging controls | `backend/src/DropLink.Api/Program.cs`; `SessionNotificationPublisher.cs`; SignalR/Vite logging configuration | `HttpSecurityTests.cs`; `SessionSignalingTests.Application_logs_omit_synthetic_credentials_codes_tickets_names_and_signaling_markers` |
| Browser credential ownership and safe UI outcomes | `frontend/src/features/session/state/`; `frontend/src/features/session/realtime/` | `SessionProvider.test.tsx`, `sessionRealtimeClient.test.ts`, `App.test.tsx` |
| Safe received-content presentation | `frontend/src/features/transfer/components/CompletedFilePanel.tsx` | `CompletedFilePanel.test.tsx` |
| PWA cache isolation and offline navigation | `frontend/public/sw.js`, `frontend/public/offline.html`, `frontend/src/pwa/` | `serviceWorker.test.ts` executes actual worker source in a controlled VM; DOM retry-link test |
| Dependency management | No M.1–M.7 package manifest changes | M.8.3 fresh audits were reported by the developer as successful with zero vulnerabilities; Codex audit attempts were blocked by sandbox registry access |

Current configured HTTP rate defaults are 5 session creations/minute/IP, 10 pairing attempts/minute/IP, 120 authenticated operations/minute/participant, 30 transfer-progress requests/minute/participant, 120 requests/minute/IP and 10,000 requests/minute globally. Transfer-progress requests also receive additional shared IP/global caps. These are local configured defaults, not production-validated capacity. HTTP source-IP partitions use the connection remote IP; trusted proxy/forwarded-header deployment configuration remains open. The SignalR message cap is 32 KiB, with one parallel invocation per client and a connection ceiling derived from twice configured maximum sessions. Production trusted origins must be explicit.

Current configured lifecycle defaults in `SessionModels.cs` and `TransferModels.cs` are: pairing code 5 minutes; approval and consent 60 seconds; connection 30 seconds; transfer inactivity 60 seconds; receiver verification 30 seconds; acknowledgement 15 seconds; outcome reconciliation 30 seconds; maximum transfer duration 30 minutes; and terminal retention 30 seconds. An approved connected session has no inactivity or absolute expiry; cleanup requires 24 continuous hours without a current authenticated SignalR registration for either approved participant, with active nonterminal transfer protection. Maximum sessions defaults to 1,000. These values are not production measurements.

Other implemented content bounds include six ASCII pairing digits; 100 MiB inclusive per file; five-file/250 MiB candidate queue limits in the frontend; 10,000 UTF-16 text units and 30,000 UTF-8 text bytes; 16 KiB binary chunk payload; 4 KiB transfer control messages; 8,192 chunks; and bounded SDP/ICE metadata. These limits do not establish total browser-memory or production capacity.

## 5. Threat traceability

Threat IDs, requirements, scenarios and residual-risk scores are from [the authoritative threat model](06-Security-and-Threat-Model.md). Scores remain estimates, not measured probabilities. “Local evidence” refers to source plus existing automated coverage; consolidated final reruns are pending. The M.7.3.3 browser report is developer-confirmed only and does not verify every threat scenario. Manual evidence for individual threat scenarios is not available beyond that broad acceptance; no threat has production verification in this report.

| Threat | Requirements | Mitigation and source/test evidence | Verification and residual risk |
|---|---|---|---|
| TH-001 Pairing-code guessing | SR-002; FR-003–004, FR-013, NFR-011 | Six-digit validation/expiry and per-IP limits in `SessionsController.cs`, `HttpSecurityRegistration.cs`, `InMemorySessionManager.cs`; session and HTTP security suites | Local partial verification; code-scoped/deployed abuse behavior remains. Residual estimate: 2×3=6 Medium. |
| TH-002 Participant impersonation | SR-001; FR-004, FR-014–016; NFR-001, NFR-012 | Credential/session checks in `SessionsController.cs`, `InMemorySessionManager.cs`; `ConnectionSecurityTests.cs`, `SessionCreationAndJoiningTests.cs` | Local auth tests; credential theft and production transport remain. Residual estimate: 2×4=8 Medium. |
| TH-003 Unauthorized signaling | SR-001; FR-004–005, FR-015 | Ticket/member/state binding in `ConnectionTicketStore.cs`, `SessionHub.cs`, `SessionSignalingRelay.cs`; `SessionSignalingTests.cs` | Local integration evidence; deployed origin/TLS/log path remains. Residual estimate: 2×3=6 Medium. |
| TH-004 Oversized incoming content | SR-003; FR-006, FR-009, FR-011; NFR-009 | Receiver/frame bounds in `fileReceiver.ts`, `binaryFrameCodec.ts`; `fileReceiver.test.ts`, `binaryFrameCodec.test.ts` | Local automated evidence; physical browser memory behavior remains unmeasured. Residual estimate: 2×3=6 Medium. |
| TH-005 Malicious shared text/XSS | SR-003; FR-007, FR-012 | Inert text/link rendering in `CompletedFilePanel.tsx`; `CompletedFilePanel.test.tsx`, content-validation suites | DOM/source evidence; no independent browser security audit. Residual estimate: 1×3=3 Low. |
| TH-006 Unsafe filenames | SR-003; FR-006, FR-011 | Filename bounds in transfer model/queue and safe download in `CompletedFilePanel.tsx`; validation, queue and completed-file suites | Local coverage; OS-specific file handling remains. Residual estimate: 2×2=4 Low. |
| TH-007 Sensitive data in logs | SR-004; FR-015, NFR-012 | Sanitized event in `Program.cs`, minimized application logs in `SessionNotificationPublisher.cs`; HTTP and SignalR synthetic-marker tests with positive control | App log tests only; proxy/host retention is open. Residual estimate: 1×4=4 Low. |
| TH-008 Excessive session creation | SR-002; FR-002, FR-016, NFR-011 | Per-IP session limit, global capacity and bounded code allocation in `HttpSecurityRegistration.cs`, `InMemorySessionManager.cs`; HTTP/session hosting/unit suites | Local evidence; deployed IP partition and host capacity are open. Residual estimate: 2×3=6 Medium. |
| TH-009 Stalled transfers | SR-005; FR-009–010, FR-016 | Inactivity and cleanup in transfer/session lifecycle code and `SessionCleanupService.cs`; transfer lifecycle, notification and coordinator suites | Deterministic tests; suspended-tab/network behavior is unverified. Residual estimate: 2×2=4 Low. |
| TH-010 Duplicate or stale events | SR-005; FR-005, FR-008–010, FR-015 | Correlated IDs/guards in `SessionProvider.tsx`, `transferCoordinator.ts`; provider, realtime and coordinator suites | Local evidence; real-network ordering remains a risk. Residual estimate: 2×3=6 Medium. |
| TH-011 Cross-session access | SR-001; FR-004–005, FR-014–016 | Session/resource binding in `InMemorySessionManager.cs`, `SessionSignalingRelay.cs`; connection security, signaling and HTTP suites | Local security tests; no independent penetration test. Residual estimate: 1×5=5 Medium. |
| TH-012 False transfer completion | SR-005; FR-009–011, NFR-006 | Receiver validation and correlated acknowledgement in `fileReceiver.ts`, `fileSender.ts`, `transferCoordinator.ts`; sender, receiver and coordinator suites | Local deterministic coverage; backend cannot independently prove peer assembly. Residual estimate: 1×4=4 Low. |
| TH-013 Compromised dependencies | SR-006; NFR-007, NFR-010 | Dependency minimization; no M.1–M.7 package manifest diff; developer-reported fresh audits found zero vulnerabilities | Audits do not establish package provenance. Residual estimate: 2×4=8 Medium. |
| TH-014 Network metadata exposure | SR-004, SR-006; FR-005, FR-015; NFR-001–002, NFR-012 | Direct peer boundary in `webrtcSessionController.ts`; limits in docs 11 and 12 | Provider data/retention is unverified; no anonymity claim. Residual estimate: 3×3=9 Medium. |
| TH-015 Malicious file contents | SR-006; FR-006, FR-011, FR-015 | Untrusted validation in `fileReceiver.ts` and inert/user-directed download in `CompletedFilePanel.tsx`; receiver and completed-file suites | No malware scan or safety guarantee; recipient controls later use. Residual estimate: 2×5=10 High. |
| TH-016 Signaling backend compromise | SR-004, SR-006; FR-004–005, FR-015–016 | Least-disclosure controls in API/realtime logging and explicit trust boundary in docs 06/09/15 | No protection against a compromised backend/operator. Residual estimate: 2×5=10 High. |
| TH-017 Credential theft/replay | SR-001, SR-004; FR-004, FR-014–016 | Ticket verifier in `ConnectionTicketStore.cs`; browser-memory ownership in `SessionProvider.tsx`; connection security/provider/realtime suites | Local tests; production URL/infrastructure log exposure remains. Residual estimate: 2×4=8 Medium. |
| TH-018 Pending-request abuse | SR-002; FR-004, FR-013, FR-015 | Pending reservation/expiry in `InMemorySessionManager.cs`; session unit/hosting tests | Local tests; deployed rate/proxy behavior remains. Residual estimate: 2×2=4 Low. |
| TH-019 Malicious signaling payload | SR-001, SR-003; FR-004–005, FR-015; NFR-011 | SDP/ICE bounds in `SessionSignalingRelay.cs` and client contract validation; signaling integration/client contract suites | Local tests include transport-boundary coverage; production edge limits remain. Residual estimate: 2×3=6 Medium. |
| TH-020 Receiver browser resource exhaustion | SR-003; FR-006, FR-009–011, FR-016; NFR-009 | Bounded files/chunks/controls/backpressure in receiver, protocol and `dataChannelTransport.ts`; receiver/protocol/coordinator suites | Browser peak memory and production throughput unmeasured. Residual estimate: 2×3=6 Medium. |
| TH-021 Session lifecycle race | SR-005; FR-004–005, FR-010, FR-013–016 | Atomic transitions and generation/terminal guards in `InMemorySessionManager.cs`, `SessionProvider.tsx`, `transferCoordinator.ts`; session/provider/coordinator suites | Local concurrency/fault tests; single-instance deployment remains assumed. Residual estimate: 2×3=6 Medium. |
| TH-022 Rate-limit bypass/overload | SR-002; FR-002–004, FR-015; NFR-011 | HTTP policy in `HttpSecurityRegistration.cs`; SignalR bounds in `SignalRConnectionOptions.cs`, `SessionSignalingRelay.cs`; HTTP/hosting/signaling suites | Partially verified; trusted proxy, deployed IP behavior and host capacity remain. Residual estimate: 2×3=6 Medium. |
| TH-023 Malicious authorized recipient | SR-006; FR-008, FR-011–012 | Consent/user actions in `TransferPanel.tsx`, `CompletedFilePanel.tsx`; transfer UI tests and broad developer-reported sharing acceptance | Cannot prevent recipient retention/redistribution. Residual estimate: 3×4=12 High. |

## 6. Phase 12 correction inventory

| Correction | Problem and correction | Evidence and limitation |
|---|---|---|
| Production exception diagnostics | Framework diagnostics could expose raw exception details. Production handler now emits a sanitized event with exception type and request ID, suppressing the raw diagnostic while returning generic Problem Details. | `Program.cs`; synthetic exception response/log tests. Does not cover host/provider logs. |
| Static asset cache-miss fallback | An unresolved `cache.match()` promise was used in a truthy fallback expression. Lookup is awaited before network fallback. | Worker suite originally had two failing cache-miss regressions; corrected suite passed 12 tests at M.2.4 and later expanded to 18. No runtime writes. |
| Cleanup notification isolation | One expired-transfer notification failure could interrupt processing subsequent events. Failures are isolated per event while stopping cancellation is rethrown. | `SessionHostingTests.Continues_processing_expired_transfer_events_when_one_publication_fails`. |
| Text/link error associations | Invalid fields lacked complete helper/error associations. Dynamic IDs and `aria-invalid`/`aria-describedby` now associate them. | `TransferPanel.test.tsx`; no AT certification. |
| Control/text contrast | Selected interactive and text colors were adjusted for theme contrast/readability. | Source CSS and DOM tests; no rendered contrast audit. |
| Browser capability detection | Missing browser APIs could surface as opaque runtime errors. Shared, side-effect-free capability inspection now gives graceful unsupported guidance and preserves optional file-selection behavior. | `browserCapabilities.test.ts`, `App.test.tsx`, transfer panel tests. Presence checks do not guarantee runtime success. |
| Startup without `TextEncoder` | Eager module initialization prevented the app importing in an unsupported browser. Initialization is deferred and capability guidance is shown. | App and binary codec tests with `TextEncoder` absent. Other operations still require supported encoders. |
| Brand semantics | Brand artwork had interactive/link semantics despite no action. It is now noninteractive. | Brand component test. |
| Theme-color consistency | Initial browser theme metadata did not match the Daylight token. Initial color now aligns with the theme and provider updates it. | Source and existing theme tests; browser chrome not separately measured. |
| Offline retry CSP compatibility | Inline `onclick` retry could be blocked by script policy. Retry is a native same-origin link. | Worker/offline DOM test; no production CSP is configured or claimed. |
| Native document navigation eligibility | Before correction, the controlled VM observed no `respondWith` call for a native credential-including root navigation. The exception is now limited to same-origin GET document routes `/` and `/index.html`. | After correction, native-navigation regressions passed; developer browser acceptance also reported. Original navigation request is forwarded unchanged. |
| Offline fallback failures | Before correction, the controlled VM observed `undefined` for a missing cached offline document because a pending lookup Promise was used as a fallback value. Lookup is now awaited; absent/failing fallback returns `Response.error()`. | After correction, VM tests cover offline hit, missing item, cache-open/match failure and live network response. Browser Cache Storage failure remains production-dependent. |

## 7. Automated test inventory

M.8.3 regression verification passed: **173 backend tests** in Debug and **173** in Release (65 unit and 108 integration tests per configuration); **586 frontend tests across 49 files**, including **18 service-worker tests**. The combined unique total is **759**; the Phase 11 closing baseline was 704, an increase of 55. Debug/Release and focused suites are repeated/subset executions and are not added to the unique total. Backend unit/integration and full frontend test suites passed with zero failures and zero skips. NuGet and npm audits did not complete because registry access was denied; they are not reported as clean.

## 8. Developer-confirmed manual browser acceptance

Prior milestone reports cover core anonymous session creation/joining, explicit approval, file/text/link sharing and consent, cancellation/lifecycle behavior, responsive layouts, keyboard navigation and focus, themes, reduced motion, PWA installation and offline behavior. K.8.1 reported 29 checks; K.9.2 reported 20 PWA checks. The developer confirmed M.6.3 acceptance and all remaining M.7.3.3 checks, including both offline failure scenarios, native retry navigation, recovery, core sharing and Cache Storage isolation. These results are developer-reported and were not independently repeated for M.8.2. Exact browser/OS versions are unavailable. No physical-device, cross-network or production-host acceptance is claimed.

## 9. Reliability and fault injection

Automated suites cover concurrent session operations, stale/duplicate notification handling, cleanup publication failure isolation, ambiguous mutation outcomes, file-read and acknowledgement failures, cancellation, terminal-state preservation, receiver boundaries, and offline cache-miss/cache-access failures. M.7.3.2 worker regressions reproduced native navigation exclusion and an undefined fallback before correction; after correction the expanded worker suite reported 18 passing tests.

An intermittent signaling-test observation was followed by repeated successful runs. Its root cause was not established; it is not described as resolved. Deterministic test success does not establish absence of a timing-sensitive production issue.

## 10. Performance evidence

The following are historical M.5.2 reported isolated measurements, not independently repeated during M.8.2. The temporary raw harness/artifacts are outside the repository and unavailable for independent review.

Environment: Windows x64, Intel Core i5-14400F, 16 logical processors, .NET SDK 10.0.405, .NET runtime 10.0.16, approximately 20,984 MiB available memory at measurement time. A temporary harness used existing Release assemblies, a stopwatch, fake clock where applicable, five warmups and 100 observations per condition; P95 used nearest rank.

| Session occupancy | Create P95 (ms) | Join P95 (ms) | Status P95 (ms) |
|---:|---:|---:|---:|
| 0 | 0.0218 | 0.0154 | 0.0163 |
| 100 | 0.0453 | 0.0233 | 0.0211 |
| 500 | 0.0838 | 0.0449 | 0.0416 |
| 1000 | 0.1519 | 0.1710 | 0.1608 |

At occupancy 1000, the creation result is expected capacity rejection, not successful creation. Transfer-admission P95 was 0.0545 ms at occupancy 0→105, 0.0497 ms at 100→205, 0.0765 ms at 500→605 and 0.1298 ms at 895→1000. For 100 creation operations using one, two and four workers, the maximum reported P95 was 0.4981 ms at starting occupancy 895 with four workers. Cleanup P95 was 0.0683 ms for 100 expired sessions, 0.6700 ms for 500 and 0.8113 ms for 1000; capacity release was verified. Forced-GC heap values below are isolated harness observations, not total host memory.

| Session occupancy | Forced-GC managed heap (approx. MB) |
|---:|---:|
| 0 | 5.39 |
| 100 | 5.46 |
| 500 | 5.75 |
| 1000 | 6.11 |

These heap measurements are isolated harness observations, not total application or host memory.

The developer separately confirmed qualitative browser responsiveness, including successful 100 MiB transfer acceptance; no numerical browser throughput or duration is inferred. Production HTTP latency, production throughput, browser peak memory and production capacity remain unmeasured. NFR latency targets are not formally validated. The current Vite build retains a JavaScript large-chunk warning; it is an optimization item, not a confirmed functional defect.

## 11. Browser compatibility and accessibility

Support is capability-based: missing required WebRTC, WebSocket, Fetch, cancellation, Blob byte access, UTF-8 encoding or secure identifiers produce guidance; file selection is optional and clipboard failures retain manual-copy options. Automated tests cover capability failure paths, form error associations, visible-focus styles and source behavior. Developer-confirmed Chrome and Edge checks are reported, but exact browser/OS versions and the full tested matrix are unavailable in the recorded evidence. Responsive, keyboard, theme, reduced-motion and browser-flow evidence is developer-reported from prior acceptance.

Source-color improvements are not rendered contrast measurements. No full WCAG 2.2 AA review, formal certification, screen-reader/assistive-technology verification, physical mobile test or universal browser claim is made. Other browser engines and versions remain unverified.

## 12. Dependency audit status

No M.1–M.7 package dependency changes were made. On 2026-12-22, the developer confirmed fresh NuGet and npm audits completed in the normal PowerShell environment with exit code 0 and zero reported vulnerabilities. This is developer-reported evidence, not an audit independently executed by Codex. Codex's M.8.3 attempts could not retrieve vulnerability metadata because of sandbox registry restrictions. The successful developer runs supersede that environment limitation for the current audit evidence; no package changes were made.

## 13. Security release gates

Statuses follow the M.8.1 investigation and the M.8.3 evidence recorded below. Local regression coverage was rerun successfully on 2026-12-22; production-dependent checks remain open.

| Gate | Status | Evidence / outstanding work |
|---|---|---|
| TC-SEC-001 Unauthorized session/cross-session access | Locally verified | Debug/Release authorization, credential and resource-binding tests passed; no independent penetration test. |
| TC-SEC-002 Unauthorized signaling | Locally verified | Debug/Release hub/API authorization and signaling tests passed; deployed origin/TLS remains open. |
| TC-SEC-003 Credential lifecycle | Partially verified | Local expiry/revocation tests; production transport/log path and final rerun pending. |
| TC-SEC-004 Pairing code | Partially verified | Validation/expiry and rate tests; deployed rate partition and proxy behavior pending. |
| TC-SEC-005 Untrusted content | Locally verified | Debug/Release receiver and inert-presentation regression suites passed; no malware scan is provided. |
| TC-SEC-006 Receiver input enforcement | Locally verified | Debug/Release receiver boundary and frame suites passed; browser peak memory remains unmeasured. |
| TC-SEC-007 Rate/resource protection | Partially verified | Local HTTP/SignalR limits; trusted proxy and host capacity pending. |
| TC-SEC-008 Logging exclusions | Partially verified | Synthetic app-log capture; infrastructure logging/retention pending. |
| TC-SEC-009 Accurate completion | Locally verified | Debug/Release acknowledgement, cancellation and terminal-state suites passed; peer receipt remains participant-reported. |
| TC-SEC-010 Cleanup | Partially verified | Debug/Release expiry and cleanup tests passed; host restart behavior remains deployment-dependent. |
| TC-SEC-011 Encrypted production communication | Pending production verification | Public HTTPS/WSS and deployed WebRTC path not inspected. |
| TC-SEC-012 Release security review | Pending final release security review | Local regression, artifact inspection and developer-reported fresh audits passed; production-dependent evidence and final release review remain open. |

## 14. Residual risks and limitations

**Deployment blockers:** public HTTPS/WSS, exact production origins, trusted proxies/forwarded headers, source-IP rate partitioning, infrastructure logging/retention, static response headers, CSP, Permissions-Policy, host resource limits, single-instance operation, rollback and restart behavior have not been verified on a deployment.

**Accepted architectural limitations:** host-only ICE can fail on some networks; cross-network connectivity is not guaranteed and no paid relay is introduced. Backend state is in memory and restart invalidates sessions. The backend cannot prove peer receipt beyond participant reports. Authorized recipients can retain content. Compromised browsers/backends are not defended against. Network metadata is exposed as required by peer networking. Downloaded files are untrusted and are not malware-scanned. Offline mode does not resume transfers. No independent penetration test has been performed.

**Verification gaps:** production capacity/latency/throughput, browser peak memory, infrastructure logs, browser-version matrix, physical devices, assistive technologies and current audits remain unverified. The intermittent signaling-test observation remains unexplained. These are not newly confirmed application defects.

## 15. Phase 13 deployment handoff

Before production acceptance, verify the following without assuming a free provider supports them:

- Select zero-cost hosting only after checking provider terms, data handling and resource limits.
- Use one public HTTPS origin with TLS and working WSS routing.
- Configure exact trusted WebSocket origins; verify Origin forwarding.
- Configure trusted proxies narrowly and verify forwarded-header handling.
- Confirm the client IP used by rate-limit partitions at the actual edge.
- Inspect infrastructure log content, access and retention; redact query credentials/tickets.
- Verify static-document security headers, including the offline document.
- Test CSP in Report-Only mode, decide enforcement, then verify the offline page and PWA.
- Assess Permissions-Policy against required browser capabilities.
- Verify production sizing, host resource limits and the single-instance assumption.
- Test restart/session invalidation, rollback and PWA update compatibility.
- Test physical-device QR pairing and same-network/cross-network connectivity; preserve host-only ICE limitations and do not add paid STUN/TURN infrastructure.
- Complete explicit production security and release acceptance.

## 16. M.8.3 final verification record

`global.json` pins .NET SDK 10.0.405 with `rollForward: latestPatch` and selects `Microsoft.Testing.Platform`. Both test projects set `TestingPlatformDotnetTestSupport` to `false`. `dotnet test --help` confirmed the MTP-native `--solution` form and support for `--no-build` and `--no-restore`.

```powershell
dotnet build backend/DropLink.slnx --configuration Debug --no-restore
dotnet build backend/DropLink.slnx --configuration Release --no-restore
dotnet test --solution backend/DropLink.slnx --configuration Debug --no-build --no-restore
dotnet test --solution backend/DropLink.slnx --configuration Release --no-build --no-restore
dotnet list backend/DropLink.slnx package --vulnerable --include-transitive
```

M.8.3 on 2026-12-22: Debug and Release solution builds passed with 0 warnings and 0 errors (about 4.6 s and 3.6 s respectively). Debug and Release solution tests each passed 173/173 (65 unit, 108 integration; about 37.1 s and 38.7 s). Additional project-level MTP runs confirmed the 65/108 split in each configuration. Codex's NuGet audit attempt exited 1: restore assets were current, but vulnerability metadata could not be loaded from `https://api.nuget.org/v3/index.json` because socket access was denied. Separately, the developer reported a successful NuGet audit in the normal PowerShell environment on 2026-12-22, exit code 0 with zero reported vulnerabilities. That successful run was not independently executed by Codex.

From `frontend/`:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
npm audit --audit-level=low
```

Frontend M.8.3 on 2026-12-22: typecheck and lint passed (about 7.3 s and 9.5 s); all 586 tests across 49 files passed (about 29.5 s); the focused service-worker suite passed 18/18 (about 1.3 s); and the production build passed (about 9.2 s). The build emitted the existing 500 kB JavaScript chunk warning: 556.65 kB minified JS (151.26 kB gzip) and 44.17 kB CSS (9.47 kB gzip). Codex's npm audit exited 1 because the registry advisory bulk endpoint failed; npm also could not write its external log. Separately, the developer reported a successful npm audit in the normal PowerShell environment on 2026-12-22, exit code 0 with zero reported vulnerabilities. That successful run was not independently executed by Codex.

The generated production inspection passed. Cache version was `f288c3cc297d6eb11119`; the concrete allowlist contains 11 existing assets, including hashed JS/CSS, bootstrap, manifest, icons and `/offline.html`. Hashed HTML references and manifest icons exist; no preview or development references were present. The worker retained same-origin GET and query/hash/Authorization/observable-Cookie exclusions, narrowly permits `credentials: include` only for `/` and `/index.html` navigation, forwards the original navigation request, uses network-first navigation, awaits the offline lookup, returns `Response.error()` for missing/failing fallback, and has no fetch-handler cache writes or forced activation. The offline output matches source, uses a visible-focus native `/` link and has no inline script, event handler or `javascript:` URL. This source/artifact inspection does not establish deployed CSP behavior.

The inspection command used was:

```powershell
$worker = Get-Content -Raw frontend/dist/sw.js
if ($worker -match '__DROPLINK_(VERSION|ASSETS)__') { throw 'Unreplaced service-worker build placeholder.' }
if ($worker -notmatch 'const VERSION = "[a-f0-9]+"') { throw 'Missing concrete cache version.' }
if ($worker -notmatch 'const ASSETS = \[' -or $worker -notmatch '"/offline.html"') { throw 'Missing concrete static allowlist.' }
if ($worker -notmatch 'new Set\(\["/","/index.html"\]\)' -or $worker -notmatch 'await cache\.match\(OFFLINE_PATH\)') { throw 'Navigation policy/fallback missing.' }
$fetchHandler = ($worker -split 'self.addEventListener\("fetch", \(event\) => \{', 2)[1]
if (-not $fetchHandler -or $fetchHandler -match 'cache\.put\(') { throw 'Unexpected fetch-handler cache write or missing handler.' }
if (Test-Path frontend/dist/droppy-preview.html) { throw 'Droppy preview included in production output.' }
```

From the repository root, verify source and inventory:

```powershell
git branch --show-current
git rev-parse HEAD
git diff --check
git diff --name-only
git diff --stat
git status --short
```

Both untracked text files, `frontend/src/pwa/serviceWorker.test.ts` and this document, were explicitly checked for trailing whitespace and a terminating newline. The developer-reported successful audits resolve the current dependency-audit gate; retain the distinction that Codex could not retrieve registry metadata in its sandbox.

## 17. Phase 12 closure criteria

Phase 12 repository closure is complete. The developer confirmed commit 437f646ca1498db12c5bc1cc29b73dbce4b42cff was pushed and that local and remote references matched with a clean working tree at closure. The Phase 12 backend/frontend regression and developer-reported dependency audits are recorded above. Repository publication does not grant production security clearance. Public-host HTTPS/WSS, infrastructure, production capacity and other deployment-dependent gates remain open until verified.

## 18. N.2 production static hosting

N.2 adds Production-only serving of the published frontend from the configured physical wwwroot using ASP.NET Core Static File Middleware. Startup fails with a sanitized message if the production web root or its index.html shell is missing. Development continues to use its existing frontend workflow and does not serve the production shell. Only / is rewritten to index.html; no general SPA fallback or directory browsing is enabled. /api, /hubs, and /health path segments, case-insensitively and at segment boundaries, bypass static serving so physical files cannot shadow backend routes.

Static shell, service worker, offline page, manifest, bootstrap script, icons, and unrecognized stable asset names receive Cache-Control: no-cache. Only Vite-style, eight-character fingerprinted JavaScript/CSS files under /assets/ receive one-year immutable caching. .webmanifest is served as application/manifest+json, compatible with the existing service-worker install checks. Existing common response security headers apply to static responses. No CSP or Permissions-Policy was added.

Production configuration remains environment-driven: set ASPNETCORE_ENVIRONMENT=Production, configure AllowedHosts to the selected exact public host, set DropLink__SignalR__TrustedOrigins__0 to the exact public origin, and configure existing DropLink__Sessions__*, DropLink__Transfers__*, and DropLink__RateLimiting__* values within their existing validation bounds. No public host, proxy trust, capacity, or provider behavior is hard-coded by this change. No generic forwarded-header middleware was added.

The new integration suite uses isolated temporary physical web roots and verifies production startup/serving, missing-shell failure, Development isolation, route reservation, traversal and file-type handling, MIME/security/cache headers, and that static requests do not consume session-creation rate allowance. Existing Production exception and HSTS tests use separate temporary shell fixtures. Focused N.2 tests passed 6/6; Debug and Release solution builds each passed with 0 warnings and 0 errors, and each full solution test run passed 179/179 (65 unit, 114 integration). An isolated local Production HTTP smoke using a temporary copy of existing frontend/dist served the shell (200, no-cache), manifest (application/manifest+json), worker, and fingerprinted JS (one-year immutable); an unknown path returned 404. This did not validate HTTPS or a deployed host. The default Windows run emitted DPAPI keyring decryption/EventLog permission diagnostics; the temporary smoke process used an EventLog-level override and made no repository configuration change. These checks do not establish real HTTPS/TLS termination, deployed WebSocket behavior, PWA installation, provider logging, production capacity, or browser behavior. Published-artifact verification is deferred to N.3; provider/proxy verification remains a later deployment gate. TC-SEC-011 and TC-SEC-012 remain open.

## 19. N.4.5.3 controlled production security hardening

The application now has an opt-in reverse-proxy forwarding capability. `DropLink:ReverseProxy:Enabled` defaults to `false`. When enabled, at least one explicit `KnownProxies` address or `KnownIPNetworks` CIDR is required; the framework loopback defaults are cleared. Entries must be valid and unique. `/0` networks are rejected. Each collection is bounded at 16 entries and `ForwardLimit` is bounded from 1 through 5 (default 1). The limit and entry caps bound parsing/configuration work while allowing a small explicitly declared proxy chain. Only `X-Forwarded-For` and `X-Forwarded-Proto` are processed; `X-Forwarded-Host` remains disabled. Header symmetry is required. The blanket `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` switch is rejected at startup. Forwarding is placed before HSTS, HTTPS redirection, and IP-based limits. These checks establish only local implementation behavior: no Render proxy addresses or networks are configured, and the provider ingress/header contract remains unresolved. Do not enable forwarding in Render before confirming trusted ingress sources, header sanitation, hop ordering, and bypass paths.

`DropLink:SecurityHeaders:CspReportOnly:Enabled` defaults to `false`. When enabled, `DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin` must be an exact HTTPS origin without credentials, non-root path, query, or fragment. The application derives a same-authority `wss://` source and emits the approved candidate only as `Content-Security-Policy-Report-Only`; it does not set enforced CSP or a report endpoint. The policy is applied to application responses including static assets, offline HTML, and API responses:

```text
default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self' wss://<configured-authority>; worker-src 'self'; manifest-src 'self'
```

The style allowance reflects existing inline style attributes; scripts have neither `unsafe-inline` nor `unsafe-eval`. Report-only mode does not block violations. A restrictive Permissions-Policy disables camera, microphone, geolocation, USB, serial, Bluetooth, and display capture, while leaving clipboard directives unspecified. Developer-reported local browser acceptance is summarized below; it does not establish deployed behavior. No CSP enforcement is authorized by this stage.

Docker packaging no longer hard-codes `--platform` on each `FROM`; the deployment target remains explicitly selected by `docker build --platform linux/amd64`. The runtime image keeps `USER app`, while application files and directories are copied root-owned and read-only to that user. The IIS `web.config` remains available to Windows publish validation and is removed only from the Linux artifact after shared validation. PDBs remain included. `ASPNETCORE_HTTP_PORTS` is cleared to avoid conflict with the entrypoint's validated `PORT` binding. A read-only root filesystem was not enabled; the observed framework Data Protection key directory under `/home/app/.aspnet/DataProtection-Keys` requires write access unless runtime observation establishes another need. The image has not been rebuilt or inspected in this environment.

Data Protection behavior was not changed. No direct application protect/unprotect consumer was found in source inspection, but framework consumers are not ruled out. Runtime observation reported an ephemeral container key directory, no persistent key volume, and key material not encrypted at rest inside the container. Restart can make any protected payload unavailable. This source investigation does not establish that all framework consumers are absent. Do not add persistence or suppress warnings without evidence of a required consumer. Existing in-memory application sessions already end on process restart.

N.4.5.3 adds reverse-proxy and CSP/Permissions-Policy integration coverage in the authorized files. The focused HTTP security and static hosting suites passed 40/40 locally. This is not provider or browser verification. `TC-SEC-011` and `TC-SEC-012` remain open. Deployment remains blocked on Render ingress trust and ticket-bearing WebSocket request logging/retention clarification, exact production origins, public HTTPS/WSS and host-filter tests, browser CSP report-only acceptance, Linux symlink validation, final Docker build/runtime permission and PORT checks, capacity testing, and the outstanding release review. Existing N.4.4 container results remain developer-reported, not evidence for the changed Dockerfile.

### N.4.5 closure evidence update

The closure evidence below supersedes the earlier pending local items in this section. Source behavior remains unchanged: forwarding is opt-in and no provider-specific trusted ranges are configured. The developer reports local Chrome/Edge CSP and Permissions-Policy acceptance, while Render proxy topology and edge logging remain unverified. CSP stays report-only; no enforcement or report endpoint is configured.

The developer reports a hardened `linux/amd64` image (`droplink-local:hardened`, manifest-list digest `sha256:4d347f82d6ca52c6c62c533d873df24f3e5c104a9d58979b93a5e72031118533`, 343.29 MB), running as `app` UID/GID 1654 with root-owned application files. Ten consolidated Docker acceptance groups reportedly passed. These are developer-provided results; see [Deployment and DevOps](16-Deployment-and-DevOps.md) for the reported checks, resource snapshot, and incomplete graceful-shutdown log evidence. They do not verify the Render host or establish a read-only whole-container filesystem.

Latest reported local application results are 200 backend tests in each of Debug and Release and 586 frontend tests: 786 unique application tests, not counting the second backend configuration as additional cases. The separate packaging suite has 21 unique tests: the Windows run passed 20 and skipped one restricted symbolic-link case; the Linux run passed 14 and skipped seven Windows-specific cases. Combined unique automated inventory is 807 across relevant runs, not a single execution. Developer-reported manual checks remain separate. The latest Windows production artifact contained 21 files / 1,073,884 bytes, worker `f288c3cc297d6eb11119`, and 11 allowlist entries. Frontend build still reports the 556.65 kB JavaScript chunk warning.

DEP-001 and DEP-002 are locally corrected and developer-accepted. Relative artifact paths now resolve from the PowerShell FileSystem provider location (including when it differs from the .NET process directory), while the validator rejects non-FileSystem paths and retains reparse-point checks. The launcher process variable is `$childProcess`, distinct from `[switch] $Child`; this does not promise automatic child cleanup after every parent failure. Windows script syntax and the Windows packaging regression suite passed in the N.4.5.5.2 verification; see the deployment guide for provenance and developer-reported manual launcher acceptance.

Residual release gates remain: Render proxy ranges, forwarding chain/header sanitization, infrastructure ticket-bearing WebSocket URL logging/access/retention, public HTTPS/WSS, edge redirect and deployed health behavior, deployed CSP, physical-device/cross-network WebRTC, free-tier capacity/cold-start/lifecycle, and hardened-image graceful-shutdown evidence. `TC-SEC-011` and `TC-SEC-012` remain open. N.4.5 local work is complete, but these results do not establish production readiness or public deployment authorization.

## 20. N.4.7.1C managed-edge security boundary

Managed-edge hosting is an explicit Production-only mode, disabled by default. It leaves forwarded-header processing disabled, rejects blanket forwarding configuration and explicit reverse-proxy conflicts, requires exact public hosts and HTTPS SignalR origins, and delegates public HTTP-to-HTTPS redirects to the declared provider edge. The application does not synthesize `Request.Scheme`, `Request.IsHttps`, or client IP. Render documents TLS termination and HTTP forwarding; the application-to-edge hop is therefore not end-to-end encrypted. The mode relies on the provider as a trusted ingress boundary and does not authenticate it per request.

Deployment verification mode is also disabled by default and requires managed-edge mode. It serves only the validated Production static application, `/health`, and a minimal no-store `/deployment-verification` diagnostic. A default-deny gate blocks all remaining dynamic paths, including APIs, SignalR hub routes, unknown routes and method/path variants, before body parsing, authentication, ticket consumption or hub execution. The diagnostic exposes only the internal request scheme and enabled-mode flags. The existing service worker limits navigation handling to `/` and `/index.html`; it does not cache or intercept the diagnostic.

Existing rate limits remain unchanged. Requests routed through a shared ingress IP share the 120/minute general IP budget, 5/minute create budget, 10/minute pairing budget and 60/minute transfer-progress IP budget. Participant limits continue to apply to authenticated operations and progress but do not provide fair anonymous-client partitioning. This remains a best-effort control for a small demonstration, with shared-bucket exhaustion and availability risks. Session count, inactivity, cleanup, and process-restart limitations remain as documented in the deployment guide.

The current SignalR connection ticket remains 256-bit, 30-second, session/participant-bound and atomically single-use. Application query redaction does not protect the ticket from upstream edge observation before application middleware. A captured unconsumed ticket can impersonate its bound participant until expiry, consumption or revocation. Provider URL/query logging, operator/export access, retention and redaction remain unresolved.

The Render Free verification workflow is application-level isolation, not private access: the web shell, health endpoint and minimal diagnostic remain publicly reachable while session APIs and SignalR are disabled. Render documents Free web services cannot receive private-network requests, while web-service IP allow-lists require Scale or Enterprise and maintenance mode is limited to paid services. Confirm the actual service plan and ingress behavior during separately approved live verification. No Render resource or deployment is authorized by this implementation. `TC-SEC-011` and `TC-SEC-012` remain open pending edge redirect/HSTS, host and origin, spoofed-header, WebSocket, infrastructure-log and release-security evidence.

N.4.7.1C automated verification passed: 53 focused managed-edge tests, 253 backend tests in each of Debug and Release, and the existing 586 frontend tests. Backend builds passed with zero warnings/errors; frontend typecheck, lint, and production build passed. The packaging validator passed 20 tests and skipped one symbolic-link case because creation was restricted. This is local evidence only and does not close production-dependent traceability gates.

### N.4.7.1E.2 developer-reported local acceptance

The developer reports a successful Production Docker build of `droplink-local:managed-edge` for `linux/amd64`, with manifest-list digest `sha256:85f7b285bb8c9820e663bbea3a05b517a0c07b6f1a0bd7c66dcbfa13fc9e6a89`. The validated Linux artifact contained 21 files totaling 1,084,208 bytes; its generated service worker version was `f288c3cc297d6eb11119` with 11 allowlist entries. The artifact validator passed.

Developer-reported local runtime acceptance used loopback-only port publication. Production startup succeeded with managed-edge and verification modes enabled. The homepage and health endpoint returned 200, with no application HTTPS redirect; health reported Healthy. HSTS was exactly `max-age=2592000`. The no-store diagnostic reported internal HTTP and both enabled flags without sensitive fields. All eight blocked dynamic paths returned 503; session creation returned a generic 503 with `Cache-Control: no-store`. Synthetic forwarding headers did not change the observed scheme, and an untrusted Host returned 400. All eight invalid startup configurations produced the expected validation exceptions and exit code 139. Test containers were stopped and removed. A resource snapshot reported 32.86 MiB memory against a 512 MiB limit and 1.08% CPU; this is a point-in-time observation, not load testing or capacity validation.

The first WebSocket attempt unexpectedly returned 403 without HSTS or `Cache-Control: no-store`; its root cause remains unconfirmed. The developer reports a controlled retest with explicit environment configuration, verified image identity, a different loopback port, proxy bypass, and verbose request inspection. Upgrade requests with both trusted and untrusted Origins returned 503 with `Cache-Control: no-store` and `Strict-Transport-Security: max-age=2592000`. No WebSocket connection was established. This verifies local verification-gate isolation, not authenticated SignalR connectivity.

The developer also reports backend Debug and Release suites passed 253/253 each (exit 0), frontend tests passed 586/586 across 49 files, and frontend typecheck, lint, and production build passed. The packaging validator passed 20 tests with one symbolic-link restriction skip. The unique application inventory is 839 tests; packaging is a separate 21-test inventory; 860 is their combined unique inventory, not one simultaneous run. Fresh NuGet and npm audits reported zero vulnerabilities (exit 0). These Docker, manual, and audit results are developer-provided and were not independently rerun during this documentation update.

Deployment-dependent risks remain: provider ingress assumptions, public HTTP-to-HTTPS redirect and HSTS pass-through, shared proxy-IP rate limits, upstream ticket/query logging and privacy, authenticated public WSS, physical-device and cross-network WebRTC, and Free-tier resource and lifecycle limits. Runtime observations still report ephemeral Data Protection keys, no persistent key volume, and key material not encrypted at rest inside the container; framework consumers remain uncertain. The 556.65 kB minified JavaScript chunk warning remains. `TC-SEC-011` and `TC-SEC-012` remain open. Local acceptance does not establish production readiness or authorize deployment.

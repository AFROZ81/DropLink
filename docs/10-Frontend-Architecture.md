# DropLink — Frontend Architecture

Version: 0.1 | Status: Frontend implementation reference; H.8/H.8.1 same-computer browser acceptance user-confirmed complete

## 1. Purpose and status

This document describes the implemented React pairing and lifecycle interface, REST and SignalR integration, WebRTC recovery, and content-transfer interface. The frontend includes typed REST contracts, in-memory credential ownership, reducer/context state, authenticated SignalR lifecycle and signaling, create/join and approval flows, revision-aware reconciliation, sanitized errors, an application error boundary, and generation-scoped peer ownership. It conducts initial and authorized replacement SDP offer/answer exchanges, bounded ICE exchange, observes the expected DataChannel, and reports local readiness. The channel supports consent-gated file, text, and link sharing with progress, cancellation, authoritative completion reconciliation, bounded temporary retention, and explicit download/copy. Local PWA support and combined production artifact packaging are implemented. The previously pushed recovery revision is deployed to the existing Render service; the current uncommitted D.10.5 foreground-resume correction is not. Physical-device and cross-network recovery remain unverified.

The frontend uses React, TypeScript, Vite, Tailwind CSS, native Fetch, React Context, and `useReducer`. The only new runtime dependency approved for this architecture baseline is the official `@microsoft/signalr` JavaScript client, pinned exactly in `frontend/package.json`. No state-management, routing, HTTP, or component library is introduced.

## 2. Current structure and feature layout

The abbreviated shell view below preserves backend health as a separate feature. `App.tsx` also mounts the session experience under `ApplicationErrorBoundary`; the session feature layout follows:

```text
frontend/src/
├── App.tsx
├── main.tsx
├── index.css
├── features/
│   └── backendHealth/
│       ├── healthCheck.ts
│       ├── BackendHealthStatus.tsx
│       └── tests
└── test/setup.ts
```

Preserve `backendHealth` as an independent feature. The current session modules have focused responsibilities:

```text
frontend/src/features/session/
├── api/                 # typed Fetch calls for session REST operations
├── model/               # lifecycle types, reducer, render-safe projection
├── credentials/         # private in-memory participant credential owner
├── realtime/            # SignalR ticket acquisition and connection lifecycle
├── state/               # provider and consumer hook
├── pairing/             # create/join entry and creator/joiner waiting views
└── components/          # lifecycle status and recovery presentation
```

The implemented create/join entry, creator code-waiting view, joiner approval-waiting view, lifecycle status/recovery panel, creator approval/rejection, safe post-cleanup outcome notices, and joiner withdrawal experience use the provider for session operations. Approval actions carry the pending participant ID captured by the rendered request; the provider checks it against its current projection before calling the API, and the backend enforces its own stale-ID guard. The UI invokes provider operations only. Creator code visibility uses the absolute server-provided expiry as an informational display bound; local countdown expiry does not mutate authoritative lifecycle state. The status API does not expose an approval deadline, so no approval countdown is shown.

Shared modules belong under `src/shared/` only when actual use across features demonstrates a common responsibility. Session modules may depend on narrow shared primitives; shared code must not import session feature internals. UI components call feature actions or hooks rather than implementing transport behavior.

## 3. Ownership and dependency boundaries

| Concern | Owner | Boundary |
|---|---|---|
| Authoritative session lifecycle, membership, permission, and revision | Backend | Read and mutate only through the documented REST API; notifications are not authoritative state |
| Participant credentials | In-memory session credential owner | Never expose through rendered output, broad component props, logs, URLs, or browser persistence |
| UI state and user intent | Session feature reducer/context | Serializable, render-safe session projection, safe errors, pending operations, and SignalR transport condition; no credential secret or large binary content |
| REST communication | Session API feature | Native Fetch, typed request/response mapping, cancellation, and sanitized errors |
| SignalR communication | Session realtime feature | Ticket acquired from REST, fresh ticket per new connection, typed event registration and teardown |
| Peer connection and ICE state | WebRTC feature | Browser-owned native state; separate from backend lifecycle and SignalR transport state |
| File/text buffers (future) | Transfer engine | Outside React render state; lifecycle and memory cleanup owned by transfer modules |

Dependency direction is presentation → session hooks/actions → session API/realtime contracts. The API and realtime modules do not import React UI components. The backend remains the authorization and lifecycle authority; client state is a scoped projection for rendering and intent handling.

## 4. Session lifecycle state

The frontend models backend lifecycle values without inventing server terminal states. The session reducer holds the current session identifier, participant role and permission, status, latest applied revision, pending participant identifier when creator-scoped, local connection-display state, and a sanitized user-facing error. Credential material is held separately by the credential owner and is not reducer state.

Apply an incoming REST status only when its revision is greater than the latest applied revision. Equal/older revisions are ignored; identical revisions are idempotent and conflicting equal-revision snapshots cannot overwrite accepted state. SignalR notifications are validated triggers to fetch caller-scoped REST status; their partial fields are never used to synthesize authoritative snapshots. Coalesce overlapping reads, defer notification-triggered reads while a user operation is active, and process any newer notification queued during a read. SignalR transport, browser-local WebRTC readiness, and backend lifecycle are separate states; an established hub connection is not peer connectivity or receiver consent.

Clear the credential owner and session UI state on 401 authorization loss, explicit session closure, or a terminal/expired state. Do not preserve credentials across reloads. Do not use localStorage, sessionStorage, IndexedDB, cookies, URLs, or browser-managed persistence for participant credentials.

## 5. REST boundary and errors

Use native `fetch` behind feature-local typed functions. The session API module owns endpoint paths, bearer-header creation, JSON parsing, cancellation signals, `Cache-Control` expectations, and mapping Problem Details to a small typed error result. Do not duplicate lifecycle authorization or infer server state from a successful button click; reconcile with the response or a status read.

The primary participant credential is sent only in the `Authorization: Bearer` header to the appropriate REST endpoint. It must never be placed in a SignalR URL. Redact credentials, pairing codes, tickets, SDP, and ICE from application logs and user-visible error detail. Generic errors should not echo request bodies or secret values.

## 6. SignalR boundary


The browser SignalR client must put its access token in the WebSocket query parameter because browser WebSocket APIs cannot set the required authorization header. The ticket is a short-lived bearer secret. The SignalR library transiently retains/uses it while constructing and opening the WebSocket URL; application code cannot guarantee memory erasure. The backend removes `access_token` from later application request diagnostics and the existing Vite proxy redacts it, but browser, extension, endpoint, reverse-proxy, hosting, and infrastructure retention remain outside the frontend's control. Configure SignalR logging to `LogLevel.None`, never forward library exception messages to Context/UI, and report only safe failure categories.

Register lifecycle and signaling event handlers before starting the connection and validate each payload at runtime. Treat notifications as transient hints, reject malformed/cross-session/recipient-inapplicable events, and reconcile through REST. On disconnect, reconcile once; keep credentials only if status remains authorized, and clear them on definitive authorization loss, unavailable session, or recipient-scoped revocation/termination. The client has bounded startup/shutdown, one active connection per provider, and explicit recovery with a fresh ticket. SignalR-only recovery preserves a healthy WebRTC peer. Initial offer/answer failure remains fail closed; established transport loss uses the accepted backend-authoritative bounded recovery flow. Replacement SDP uses the existing bounded SignalR recovery coordinator when needed, then revalidates authoritative cycle, epoch, generation and deadlines before a one-shot exchange. Dispose handlers and stop obsolete connections on reset, termination, authorization loss, or provider cleanup. Transfer recovery remains deferred; no ICE restart or transfer replay is introduced.

The Vite development and preview proxies retain TLS verification and the browser Origin. Do not weaken `secure: true`, add wildcard CORS, or silently add development origins to production configuration.

## 7. WebRTC connection foundation and transfer boundary

After authoritative approved `Connecting` state and authenticated SignalR readiness, `SessionProvider` owns one logical-session recovery coordinator and separately identified native peer generations. It performs one initial SDP/ICE negotiation and monitors one reliable ordered DataChannel. Established interruption withdraws local readiness and retains the same peer during the backend-authoritative passive window. Fresh readiness is reported for the current cycle, epoch, readiness generation and peer generation; recovery is complete only after authoritative bilateral `Ready`. The coordinator may authorize exactly one replacement peer for a backend-advanced epoch. The provider invalidates old ownership before disposal, creates one replacement, transfers the recovery authorization to the new peer generation, joins existing SignalR recovery if needed, and starts one Creator-offer/Joiner-answer exchange only after fresh status validation. Signaling send/subscription and inbound dispatch are tied to the current peer owner. Recovery exhaustion or replacement failure leaves a valid logical session open and does not resume/replay transfers. Initial negotiation failure, authorization loss, expiry and terminal state retain cleanup behavior. Backend `Connected` alone is not proof of transport readiness. See [11-WebRTC-Architecture.md](11-WebRTC-Architecture.md) and [12-Transfer-Architecture.md](12-Transfer-Architecture.md) for the implemented boundary and limits.

Backend connectivity reports from the same participant are idempotent while the session remains `Connecting`; only the distinct peer report completes the transition. When an API or SignalR operation discovers expiry, the backend invalidates credentials and pairing codes synchronously and preserves a bounded cleanup event for ticket revocation, connection cleanup, and best-effort notification. A pending event can temporarily retain its session-capacity slot until cleanup processes it.

## 8. Error handling and cleanup

Expected REST outcomes become typed feature results; transport errors and malformed responses become sanitized failures. Safe error categories remain distinct in the UI, valid `Retry-After` values provide rounded wait guidance, and caller cancellation is not presented as a failure. An ambiguous mutation is described as unresolved and is never automatically repeated. The connectivity report receives at most one authenticated status reconciliation; unresolved `Connecting` fails closed and attempts authorized session closure. Authorization loss clears sensitive state and stops real-time and peer activity. A terminal session also clears credentials, listeners, timers, peer resources, and transient view state. Cleanup operations are idempotent. Do not retry non-idempotent lifecycle calls blindly. Reconciliation reads backend status and revision before presenting a recovered view. An application error boundary outside the session provider presents a safe reload fallback for rendering failures; asynchronous and event-handler failures remain handled by their respective operation paths.

## 9. Testing strategy

Use the existing Vitest, React Testing Library, and jsdom setup. Automated coverage includes pure reducer transitions and stale-revision rejection; typed Fetch requests, cancellation, status mapping and secret exclusion; credential cleanup; SignalR options, event validation, ticket acquisition, explicit recovery, handler teardown, bounded lifecycle races, REST reconciliation, and fail-closed terminal behavior; backend-health behavior; the application error boundary; and the G.8.2 App-level StrictMode create/reconcile regression. Mock transport boundaries rather than claiming browser WebSocket, WebRTC, or real-network behavior. The developer confirmed the requested G.8 manual pairing, lifecycle, recovery, responsive viewport, keyboard, and browser-storage checks; no browser automation dependency is installed. This confirmation is distinct from automated browser compatibility or assistive-technology certification.

## 10. Phase 6 implementation sequence

The table records the implementation sequence. G.1-G.8 frontend session coordination and H.3-H.7 browser peer-connection functionality are implemented. The user confirmed the H.8/H.8.1 same-computer, two-context browser acceptance described in Section 18. Phase 8 subsequently implemented accepted file, text, and link transfer; physical-device and cross-network connectivity remain unverified.

| Milestone | Planned scope |
|---|---|
| G.1 | Architecture and approved SignalR dependency setup; this document |
| G.2 | Typed frontend session and REST contracts, error mapping, and API-focused tests |
| G.3 | In-memory credential ownership and reducer/context session state, with lifecycle and revision tests |
| G.4 | Authenticated SignalR client, typed pairing/lifecycle notifications, REST reconciliation, explicit recovery, and cleanup |
| G.5 | Session creation, pairing-code join, and lifecycle status interface using the REST boundary |
| G.6 | Pending join and creator approval/rejection experience with revision reconciliation |
| G.7 | Pairing-flow integration, authorization-loss/terminal cleanup, and end-to-end UI verification |
| G.8 | Accessibility, responsive behavior, security review, and final frontend verification |

At this architecture-planning checkpoint, H.3-H.7 provided the WebRTC connection foundation and content transfer remained separate future work pending its own approved scope. Phase 8 later implemented that approved transfer scope; the historical sequencing and approval boundary remain unchanged.

## 11. Dependency and security verification record

The approved package is `@microsoft/signalr@10.0.11`, pinned without a version range. npm registry metadata reports MIT licensing, no deprecation field, no peer dependencies, and five direct Node-oriented dependencies: `ws`, `node-fetch`, `eventsource`, `fetch-cookie`, and `abort-controller`. The reported unpacked package size is 2,838,457 bytes. The resolved temporary dependency graph contained 17 package entries including the requested client; `npm audit --audit-level=low` reported zero vulnerabilities. A separate package advisory lookup reported no direct vulnerability for this SignalR JavaScript client version. These checks describe dependency metadata and known advisories, not a security certification.

The ASP.NET Core SignalR JavaScript client is versioned with the server components; Microsoft states supported clients can connect to supported servers. The 10.x client aligns with this .NET 10 backend. The npm package page identifies `@microsoft/signalr` as the ASP.NET Core client and documents its official TypeScript/JavaScript usage. Backend and client versions should be rechecked during future upgrades.

## 12. G.8 verification record

The recorded verification run produced these results:

| Check | Result |
|---|---|
| Backend Debug build | Passed; 0 warnings, 0 errors |
| Backend Release build | Passed; 0 warnings, 0 errors |
| Original G.8 Debug solution tests | 122 passed, 1 failed, 0 skipped. `Session_revocation_cancels_in_flight_exact_connection_delivery_and_clears_negotiation` received a socket-close exception while its test helper awaited an invocation completion after termination. The server had already delivered the close; the helper's later receive raised `InvalidOperationException` outside its expected exception filter. G.8.1 corrected this test-helper race; see the follow-up record below. |
| Backend Release solution tests | 123 passed, 0 failed, 0 skipped |
| Backend package vulnerability audit | No vulnerable packages reported for the five solution projects |
| Frontend typecheck and lint | Passed |
| Frontend tests after G.8.2 | 162 passed across 16 files |
| Frontend production build | Passed |
| Frontend dependency audit | 0 vulnerabilities reported |
| Live backend | Startup failed in this environment. Logs reported failure to decrypt an existing DPAPI-protected Data Protection key and access denied while writing a Windows Event Log entry for the hosted-service failure. `dotnet dev-certs https --check` also reported no valid certificate. No keys, certificates, trust settings, or permissions were changed. |
| Live frontend/proxy | Vite started and `/` returned HTTP 200. Proxied `/health` failed with connection refused because the backend was not listening; Vite was then stopped. |
| Manual browser verification | Developer confirmed all required G.8 browser acceptance checks passed. The pairing flow reached authoritative `Connecting` with SignalR live updates connected; requested lifecycle, recovery, viewport, keyboard, and browser-storage checks were also confirmed. |

Automated live-startup limitations above describe the Codex environment. The developer subsequently completed the manual browser checklist in their local environment. This user-confirmed acceptance is not a claim of broad browser compatibility or production deployment verification, and it does not establish WebRTC connectivity.

## 13. G.8.1 test-stability correction

The reported failure was caused by concurrent reads from the same TestServer WebSocket. `SignalSocket.AssertTerminatedAsync` read the physical close frame while the pending invocation completion reader also called `ReceiveAsync`. A subsequent read after the close frame produced `InvalidOperationException: Close already received`.

The test helper now serializes termination and message reads through its existing receive semaphore. It recognizes `CloseReceived`, `Closed`, and `Aborted` before starting another read. The termination assertion still requires one of those terminal states; a `WebSocketException` is accepted only when the socket is observably terminal. Production code and the original revocation, exact-connection delivery, negotiation cleanup, and physical termination assertions were unchanged.

| G.8.1 verification | Result |
|---|---|
| Focused revocation test, Debug | 1 passed, 0 failed |
| Focused revocation test, Release | 1 passed, 0 failed |
| Backend Debug and Release solution builds | Both passed; each had 0 warnings and 0 errors |
| Backend Debug solution tests | 123 passed, 0 failed, 0 skipped |
| Backend Release solution tests | 123 passed, 0 failed, 0 skipped |

The original G.8 failure is retained above as the event that prompted this correction. Manual browser acceptance was later confirmed by the developer; the G.8.1 test correction itself did not complete that review.

## 14. G.8.2 session-creation regression

An App-level regression test was added in `frontend/src/App.test.tsx`. It renders the real application composition under React StrictMode, exercises session creation with HTTP 201 and authoritative status retrieval with HTTP 200 using backend-compatible JSON shapes, verifies the `WaitingForPeer` creator view and pairing-code expiry, confirms SignalR startup is reached, and checks that the healthy backend-health panel state is preserved. The test uses the actual provider, credential owner, runtime response validation, reducer, and rendered UI.

The regression test reproduced a StrictMode provider synchronization defect: cleanup advanced the private generation and reset its state reference; the following effect setup saw that reference already synchronized and did not dispatch the generation reset to React's reducer. Subsequent generation-scoped actions were therefore ignored by React, despite the successful POST and status reconciliation. Provider setup now dispatches the reset for the current generation so the reducer is synchronized after StrictMode cleanup. The regression test passes after this correction.

This reproduction establishes the defect exercised by the regression test. It does not independently establish that every symptom in the original manual report had the same cause. In particular, the reported backend-health reset was not reproduced by the test; the test confirms that health state remains intact across the corrected session creation flow. No conclusion is recorded about whether the original browser also navigated or reloaded.

| G.8.2 verification | Result |
|---|---|
| App-level StrictMode create/reconcile regression | Added; reproduced the provider/reducer generation mismatch before correction; passes after correction |
| Frontend typecheck | Passed |
| Frontend lint | Passed |
| Frontend tests | 162 passed across 16 files |
| Frontend production build | Passed |
| `git diff --check` | Passed |

## 15. Manual browser acceptance and remaining product boundary

The developer confirmed all required G.8 manual browser acceptance checks passed. The reported successful pairing workflow reached authoritative backend state `Connecting` while SignalR live updates were connected. Confirmation covered session creation/joining, incoming pairing, approval, pairing-code invalidation, closure and remote termination, rejection/replacement, withdrawal, invalid/expired codes, interruption and explicit recovery, reload cleanup, the requested viewport sizes, keyboard/focus behavior, and absence of credentials from persistent browser storage.

This verifies the browser session-coordination workflow at the tested setup and time. The later H.8 browser acceptance, recorded in Section 18, separately verified the peer connection, ICE, DataChannel readiness, bilateral backend connectivity state, reload cleanup, and H.8.1 session termination. At that G.8.2 checkpoint, file, text, and link sharing had not yet been implemented; Phase 8 later implemented and accepted those features.

## 16. H.6 WebRTC readiness implementation and verification

H.6 activates one peer controller for an approved session generation after authoritative `Connecting` state and authenticated SignalR readiness. The controller observes the expected reliable, ordered DataChannel and reports local readiness only after SDP completion, `connectionState === "connected"`, and `readyState === "open"`. The provider sends at most one authenticated connectivity report per generation, reconciles by session revision, and fails closed on unresolved report outcomes. Local status remains separate from backend lifecycle status. No live H.6 browser run is claimed.

| H.6 check | Result |
|---|---|
| Frontend typecheck | Passed (`npm run typecheck`) |
| Frontend lint | Passed (`npm run lint`) |
| Frontend tests | 241 passed across 19 files |
| Production build | Passed (`npm run build`) |
| Dependency audit | 0 vulnerabilities (`npm audit --audit-level=low`) |
| Browser WebRTC connectivity | Not verified live; deterministic mocks do not establish browser interoperability or network connectivity |

## 17. H.8 automated verification status

The H.8 automated verification completed with backend Debug and Release builds passing with 0 warnings and 0 errors. Debug and Release solution tests each passed 126 tests with 0 failures and 0 skips. Frontend typecheck, lint, 248 Vitest tests across 19 files, and production build passed. NuGet and npm vulnerability audits reported no vulnerable packages. The user subsequently confirmed H.8/H.8.1 manual browser acceptance; see Section 18. At this historical checkpoint, file, text, and link transfer was not implemented. Physical-device and cross-network connectivity remain unverified.

## 18. H.8/H.8.1 manual browser acceptance

The user confirmed successful testing in two browser contexts on the same computer. Both native peer connections and ICE connections reached `connected`; signaling reached `stable`; host candidate pairs succeeded; both DTLS transports reached `connected`; and the expected `droplink-content-v1` DataChannels opened. The backend reached authoritative `Connected`. Reload returned each context to Create/Join without restoring the previous session, and no participant credentials appeared in localStorage or sessionStorage.

The user also confirmed H.8.1 behavior: End session is visible to both creator and approved joiner. The existing close action disposes local WebRTC resources before attempting backend closure. The creator ended an established session and the joiner observed termination; a fresh session connected; then the joiner ended an established session and the creator observed termination. These are user-supplied manual results, not automated browser-test results. Automated panel regression coverage verifies that both approved roles receive the action and that duplicate closure clicks are suppressed while closure is pending.

At the H.8/H.8.1 checkpoint, this acceptance did not verify connectivity between physical devices or across networks, broad browser compatibility, or production deployment. Host-only ICE remains configured. The post-establishment interruption grace period remains a provisional 10 seconds. File, text, and link transfer was implemented and accepted later in Phase 8.

## 19. H.8.1 final closure verification

The final closure run passed backend Debug and Release builds with 0 warnings and 0 errors. Debug and Release solution tests each passed 126 tests, with 0 failures and 0 skips. The NuGet vulnerability audit reported no vulnerable packages. Frontend typecheck, lint, 252 Vitest tests across 19 files, and production build passed; `npm audit --audit-level=low` reported 0 vulnerabilities. The focused SessionStatusPanel suite passed 11 tests, including creator and joiner End session access, duplicate-click prevention while closure is pending, pending-joiner restriction, refresh, and existing recovery controls.

## 20. J.2 browser capability preflight

The shared browser capability utility is the single source of truth for the required `RTCPeerConnection` capability. Session-entry preflight checks it without constructing a peer connection; when unavailable, Create and Join remain blocked before their REST requests. The peer-connection factory uses the same detection and retains its runtime construction-failure handling. The developer confirmed all 8 J.2 manual browser checks, including normal create/join/approval, successful small transfer, unsupported guidance, no requests from blocked actions, and restored behavior after removing the temporary override. Previously executed J.2 verification reported 397 frontend tests across 35 files, with typecheck, lint, production build, npm audit, and whitespace checks passing; npm reported zero vulnerabilities. The historical backend result was 165 passing tests, for 562 combined unique tests. These are prior accepted results, not a rerun for J.3.

## 21. J.3 feedback and documentation verification

J.3 simplified transfer error, progress, offer, and received-content capacity wording without changing error contracts, transfer state, content ownership, or capacity calculations. Safe rate-limit wait guidance and ambiguous-outcome wording remain; technical diagnostics stay in internal state but are not rendered. Received-content summaries distinguish available items from retained/reserved capacity, keep pending items hidden and counted, and label memory values as estimates rather than measured browser memory. Focused `TransferPanel` and `CompletedFilePanel` tests passed 20 tests across two files. Full frontend verification passed typecheck, lint, 400 tests across 35 files, and production build; npm audit reported zero vulnerabilities. The historical backend count remains 165 passed and was not rerun for this frontend-only task. No new manual browser acceptance was performed for J.3.

## 22. J.5 final verification and Phase 9 closure status

J.1 integration audit, J.2 browser capability preflight, J.3 feedback/documentation consistency, and J.4 consolidated functional acceptance are accepted. The developer confirmed 8/8 J.2, 10/10 J.3, and 15/15 J.4 browser checks. J.4 used a local Release backend and Vite production preview; these results do not establish production-host or physical-device behavior. Source inspection and accepted evidence assess FR-001 through FR-016 as implemented, with no confirmed unresolved functional blocker.

J.5 automated verification: backend Debug and Release builds succeeded with zero warnings and zero errors. The unit and integration test assemblies both passed in each solution run; each run reported 165 passed, zero failed, and zero skipped. Frontend typecheck, lint, 400 tests across 35 files, and production build passed. NuGet direct/transitive and npm vulnerability audits reported no vulnerable packages. The combined unique automated test count is 565; repeated configurations and focused subsets are not counted again. These automated results are distinct from the developer-confirmed manual acceptance above.

Repository integrity checks passed `git diff --check` and untracked-text whitespace validation. The pending paths remain the 14 authorized J.2/J.3 files plus these two approved closure-documentation updates; no staged changes, dependency changes, backend/protocol changes, generated artifacts, or unexpected paths were found. Git reported an inaccessible user-level ignore file and a README line-ending conversion warning; neither was a repository integrity failure.

**Phase 9 historical implementation and acceptance record.** At that checkpoint, automatic reconnect, renegotiation, and ICE restart were not implemented. Later D.5/D.6 work added bounded provider-level SignalR and transport recovery, including explicitly authorized replacement negotiation; the SignalR client itself still has built-in automatic reconnect disabled. Transfer resumption/replay and restoring a session by full page reload remain unsupported. Host-only ICE and best-effort connectivity, physical-device and cross-network behavior, broad browser compatibility, actual browser memory use, performance, and independent security assessment remain unverified. Production HTTPS/WSS and reverse-proxy behavior were later exercised in local deployment checks; the recovery revision is now deployed to the existing Render service, but Android and cross-network recovery acceptance remains outstanding. This is not unrestricted public-production readiness or security certification.


## D.6 lifecycle, recovery and availability

SessionProvider owns one logical session-scoped recovery coordinator and a distinct, optional native peer owner. Visible `visibilitychange`, `pageshow`, and `focus` events enqueue coalesced authoritative reconciliation and replacement-readiness reannouncement; they never close sessions. Only a genuine transition from background, blur, or pagehide to visible also invokes one attempt through the existing `retryConnection` path. That path reads fresh backend status and relies on backend retry eligibility, cooldown, cycle limits, authoritative deadlines, ownership checks, and coordinator single-flight behavior. The Retry connection control remains available for a valid interrupted logical session so it can perform a fresh eligibility check; cached ineligibility is not represented as permission to retry. If the in-flight workflow retires its peer, one peerless follow-up may run on that same foreground transition; it is bounded and does not reuse the retired peer. Ordinary foreground events do not start a new cycle, and an ineligible/exhausted result is not looped. A retired peer binding is retained separately from the latest authoritative transport counters. Peerless adoption accepts only a backend-confirmed active replacement cycle whose epoch and readiness generation advanced from that retired binding, and reserves exactly one newer local peer generation. Outgoing admission requires approved, nonterminal, reconciled session state, authoritative transport Ready, local peer readiness, and SignalR control-plane availability. D.7 binds active transfer authorization to the current peer owner and authoritative transport counters. Interruption immediately stops local channel work and pauses an outgoing queue while preserving its selected `File` references and exact active transfer identity. The active outcome must be reconciled before a user can continue remaining files. Interrupted transfers are never automatically resumed, resubmitted, or replayed; starting a replacement transfer requires a new explicit request.

Local content preparation is scoped to the approved logical session owner, not to WebRTC peer generation or transport readiness. During an approved Connecting or Connected session, users can select or drop files, edit text/link drafts, manage queued files, and access retained received content while transport is interrupted or authoritative status is being reconciled. File-picker results are accepted only if the captured session ID, participant ID, and logical owner generation are still current; reset, closure, expiry, or a newer session rejects stale results. These local actions do not submit or resume transfers. Sending, accepting, and transfer progression continue to require current authoritative transport and control-plane admission.

## 23. Temporary opt-in runtime diagnostics

The frontend includes a temporary, local diagnostic drawer for investigating browser lifecycle and transfer-runtime behavior. It is disabled unless the page is opened with the exact query parameter `?droplink-diagnostics=1`; the parameter is non-sensitive and is not retained by the application. The drawer reads a safe provider projection and an allowlisted event stream. It does not call session, recovery, signaling, or transfer operations.

Events remain in memory only, with a maximum capacity of 300 (oldest entries are evicted). Reports use local sequence and flow numbers rather than session, participant, negotiation, or transfer identifiers. Fields are restricted to approved state names, safe result/error categories, bounded deadlines, aggregate queue counts, HTTP status, and coarse 25% progress buckets. Filenames, file/text/link contents, URLs, credentials, pairing codes, tickets, request/response bodies, SDP, ICE, network addresses, raw exception messages, and stacks are excluded. Copying is an explicit user action; the app does not upload or persist reports. Browser execution gaps are observations between callbacks and do not prove that the browser was suspended.

The feature is diagnostic-only. Its event sink catches its own failures, and disabled mode records no events. Recovery diagnostics now distinguish status-read outcomes from transport outcomes and include allowlisted recovery operation/result, SignalR exhaustion, ticket acquisition, fresh eligibility source, previous peer versus authoritative binding, rendezvous waiting, and deadlines. They still exclude request bodies, IDs, credentials, tickets, content, network details, and raw exceptions. The diagnostics add no backend endpoints or telemetry. Physical Android/PC reproduction and review of copied sanitized reports remain developer acceptance tasks.

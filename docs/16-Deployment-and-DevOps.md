# Deployment and DevOps

- **Revision:** 0.1
- **Status:** Windows production packaging and Linux Docker packaging are implemented for local review. The developer reports the previously pushed recovery revision deployed to the existing Render Free service; current uncommitted D.10.5 changes are not deployed. Physical-device/cross-network acceptance, hosting-provider security evidence, capacity behavior, and unrestricted production readiness remain unverified; see the current D.10 recovery acceptance note and historical N.4 records below.

## 1. Deployment shape

DropLink is packaged as one framework-dependent ASP.NET Core 10 application. The API serves the built React application from its `wwwroot` directory on the same origin. HTTP APIs, SignalR, health and frontend assets therefore share the host origin. WebRTC content remains browser-to-browser when peer connectivity permits; the server does not become a content relay. A process restart clears the in-memory session state.

The publishing scripts create a local artifact only. They do not deploy, provision hosting, configure DNS, create certificates or change machine-wide settings. The ignored output is `artifacts/publish/DropLink/`.

## 2. Prerequisites and publishing

Use Windows PowerShell 5.1, the .NET SDK selected by repository `global.json` (10.0.405 with its declared `latestPatch` roll-forward policy), .NET 10 runtime, Node.js/npm, and the existing trusted localhost development certificate for local smoke tests. The exact supported Node release is not pinned in `package.json`; use the project’s existing Node installation. Publishing uses the existing lockfile and does not add packages.

From the repository root:

```powershell
.\scripts\Publish-Production.ps1
```

The script runs `npm ci`, `npm run build`, `dotnet restore`, and Release `dotnet publish` with framework-dependent output, no runtime identifier, and no apphost. A failed command stops the workflow; a failed frontend build cannot fall through to stale `frontend/dist` output. Frontend files are copied into the staged API publish output and the shared validator must pass before promotion.

The final layout contains the API DLL, dependency and runtime manifests, referenced project assemblies and generated `web.config`, plus `wwwroot/` with the Vite index, hashed JS/CSS, PWA worker, offline page, manifest, bootstrap script, favicon and three installation icons. The validator checks the exact frontend inventory against the generated worker allowlist, resolves HTML and manifest references, validates worker paths and recomputes its SHA-256 cache version from each ordered UTF-8 path followed by the corresponding file bytes. This consistency check detects accidental mismatch; it is not artifact signing or proof against an actor able to rewrite the whole artifact.

## 3. Filesystem safety and promotion

Publishing uses a unique staging directory under `artifacts/publish` and an exclusive lock file to prevent two publishing runs from sharing promotion state. Canonical path containment checks constrain the final path and script-owned staging paths. Ancestor, source and artifact enumeration rejects reparse points rather than following junctions or symbolic links. The validator also rejects extra frontend files, source maps, source files, environment files, repository metadata, test outputs and Droppy preview files.

After the staged output validates, an existing `DropLink` directory is renamed to a unique timestamped backup, then the staged output is moved into place. A promotion failure attempts to restore the prior directory. Previous successful backups are retained and can accumulate; inspect them before manually removing one. If rollback reports a failure, preserve both the named backup and staging path and follow the error’s recovery instructions. This local same-volume rename procedure is not a claim of atomic remote deployment or a backup strategy.

## 4. Artifact validation limits

`scripts/Validate-PublishedArtifact.ps1` checks required API and frontend files, .NET 10 framework-dependent runtime metadata, dependency-manifest presence, safe XML parsing of IIS configuration, and the exact generated static-file set. It refuses reserved `api`, `hubs` and `health` entries in the frontend root. Its `-RunNegativeTests` mode makes disposable copies and checks missing files, broken worker metadata, unexpected assets, route collision, missing API assembly and invalid XML. It does not execute JavaScript or claim comprehensive secret scanning. Artifact input is resolved once through the PowerShell FileSystem provider, so relative paths use the caller's PowerShell location even when .NET's process current directory differs. Non-FileSystem paths are rejected. Literal-path behavior and ancestor/tree reparse-point checks remain in place; a junction regression test is Windows-gated.

## 5. Local published-app smoke test

After a successful package:

```powershell
.\scripts\Start-Published.ps1
```

The launcher validates the artifact, requires an existing valid trusted localhost certificate via `dotnet dev-certs https --check --trust`, checks that loopback port 5443 is available, and opens a visible PowerShell window running the published DLL directly. It sets Production environment, `AllowedHosts=localhost`, the exact local SignalR trusted origin `https://localhost:5443`, and Kestrel's current-user `My` store lookup for the `localhost` certificate. It does not export a PFX, persist environment variables, disable TLS checks, fall back to HTTP, or terminate another process. The parent confirms HTTPS `/health` and `/` return expected responses within 30 seconds. Its process reference is `$childProcess`, separate from the `[switch] $Child` parameter. Stop the launcher-owned app with Ctrl+C in its visible window; no automatic orphan cleanup is promised for every parent failure.

If the existing certificate is absent, create/trust it manually only when appropriate for your development machine, using the normal .NET developer workflow. The script never does that work. Local HTTPS acceptance does not prove public HTTPS or physical-device reachability.

## 6. Configuration and IIS

The local launcher’s process-scoped settings are for localhost only. Public hosting must provide HTTPS, a narrowly configured allowed-host value, and the exact deployed SignalR trusted origin through the provider’s supported configuration mechanism. Never place participant credentials, connection tickets, content or private configuration in published files or logs. Do not copy the local origin into a public deployment. Review reverse-proxy forwarded headers and WebSocket support before selecting a host.

The generated `web.config` is produced by the installed .NET Web SDK. The validator checks that it launches `dotnet .\DropLink.Api.dll` and reports its hosting model and stdout logging setting; it does not rewrite either. Inspect the actual generated values for each SDK/publish. No provider-specific hosting model is selected here. For IIS, confirm the host’s ASP.NET Core Module/runtime support and its recommended in-process/out-of-process model before deployment.

## 7. PWA, rollback and operational boundaries

The service worker precaches only its generated, bounded static shell allowlist. API, health, SignalR, credential-bearing and transfer requests remain outside that cache policy. Deploy the entire validated artifact as a consistent unit so the worker version and hashed files stay aligned. A rollback should restore the complete previous artifact, including worker and assets, rather than mixing files between versions. Existing browser cache cleanup/update behavior remains as implemented; this packaging task does not modify it.

Application logs can contain operational exceptions, but do not add credentials, pairing codes, tickets, transferred filenames/content, SDP or ICE data. Review provider access logs and retention separately. The artifact validator is not an authenticity, malware or comprehensive secret-scanning system.

## 8. Hosting selection and open gates

The developer reports the existing Render Free service is provisioned and serves the deployed recovery revision. Earlier N.3/N.4 statements below that describe Render as a candidate or say no deployment occurred are historical checkpoint records, not current status. The accepted N.4.1 assessment identified Free-instance capacity and sleep behavior, ephemeral in-memory session loss, bounded usage and log-retention limitations, and unresolved inbound proxy trust and provider logging questions. Use no paid services or trials; verify current plan terms and zero-cost safeguards before further hosting changes.

TC-SEC-011 and TC-SEC-012 remain open. Remaining acceptance includes provider-specific configuration review, public HTTPS/WSS and trusted-origin verification, access/log privacy review, resource/capacity testing, rollback rehearsal, physical-device and cross-network WebRTC checks, and browser PWA checks. Local HTTP/HTTPS artifact checks do not establish browser-level WebSocket, pairing, file/text/link transfer, QR origin, service-worker offline behavior or restart recovery. Restart intentionally invalidates in-memory sessions.

### Manual browser acceptance after packaging

With the local published app, verify the actual SignalR WebSocket, create and join a session, creator approval, file/text/link transfers and QR URL origin. Verify service-worker registration, offline navigation fallback and recovery, and that restarting invalidates the prior session cleanly. Separately repeat suitable checks on the actual HTTPS host and physical devices; localhost is not evidence of public connectivity.

## 9. Evidence status

On 2026-12-23, Windows PowerShell 5.1 parsed all three scripts successfully. `scripts/Publish-Production.ps1` completed `npm ci` (251 packages), `npm run build` including typecheck, backend restore (up to date), Release framework-dependent publish, staged validation and promotion. The build reported the existing 556.65 kB minified JavaScript chunk warning. The promoted artifact contained 21 files totaling 1,067,380 bytes. Its generated worker version was `f288c3cc297d6eb11119` with 11 ordered precache entries. The generated IIS file used `processPath="dotnet"`, `arguments=".\DropLink.Api.dll"`, `hostingModel="inprocess"` and `stdoutLogEnabled="false"`.

The validator passed the promoted artifact and 11 isolated negative checks: missing index, missing referenced asset, missing icon, incorrect worker version, unexpected allowlist entry, unexpected static asset, source map, reserved route collision, missing backend assembly, invalid IIS XML and a junction/reparse point. A second successful publish replaced the artifact and retained the previous validated output as a named backup. A synthetic pre-existing lock test confirmed the publisher does not remove a lock it did not acquire.

The local launcher revalidated the artifact, then stopped at the required non-mutating certificate check because this environment reported `No valid certificate found.` It did not create or trust a certificate. Therefore HTTPS health/root readiness, static response headers/MIME, SignalR/WebSocket, PWA browser behavior, session pairing, transfers, and restart behavior were not exercised in this environment. Earlier N.2 static-hosting checks and the previously reported 765-test inventory are not rerun evidence for N.3.3. Public hosting and browser acceptance remain pending.

## 10. Linux Docker packaging

`Dockerfile` builds a fresh frontend with `npm ci` and `npm run build`, publishes the API for framework-dependent .NET 10, combines both outputs, and runs the shared validator in Linux mode before copying the validated files to the ASP.NET Core runtime image. After validation, the Linux artifact removes IIS-only `web.config`; the Windows publish artifact retains it and continues through the IIS validator. PDB files remain for diagnostics. The runtime stage contains neither Node.js/npm nor the .NET SDK and runs as the image's built-in `app` user. `/app` files and directories are root-owned and readable but not writable by `app`; the entrypoint remains executable and `USER app` is preserved. `ASPNETCORE_HTTP_PORTS` is explicitly empty to avoid conflict with the entrypoint's validated `PORT` binding. The entrypoint validates `PORT` (default 10000), binds one HTTP listener to `0.0.0.0`, and uses `exec dotnet`; it does not configure forwarded headers, TLS, trusted origins, credentials or background work. The image is intended for a later managed TLS proxy and is not authorization to expose an unprotected listener.

The Dockerfile uses pinned image tags `node:26.15.0-bookworm-slim`, `mcr.microsoft.com/dotnet/sdk:10.0.405-noble`, and `mcr.microsoft.com/dotnet/aspnet:10.0.16-noble`. It no longer hard-codes a platform on each `FROM`; select the deployment target explicitly with `docker build --platform linux/amd64`. This does not claim multi-architecture compatibility. Runtime and SDK versions and resolved image digests must be recorded from an actual successful pull/build. They were not verified in the restricted Codex environment, so no digest or image-version verification is claimed. Do not silently substitute tags. Rebuild regularly to take approved image security patches, review upstream release notes, update explicit tags as a separately reviewed change, and retain/review resolved digests; tags alone are not immutable.

The focused `.dockerignore` excludes repository metadata, IDE files, package/build/test outputs, generated artifacts, logs, environment/local configuration, certificates and keys, test projects, and the Droppy preview. It retains the root SDK pin, backend source, frontend lockfile/source/public assets and Vite inputs, and packaging scripts. This is build-context hygiene, not comprehensive secret scanning.

Build and inspect locally:

```powershell
docker build --platform linux/amd64 -t droplink-local:review .
docker image inspect droplink-local:review
docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}} {{json .Config.ExposedPorts}}' droplink-local:review
```

Any local port mapping must bind only to loopback, for example `-p 127.0.0.1:18080:10000`. Do not use this HTTP-only check as evidence of public HTTPS/WSS. Do not run broad Docker prune/cleanup commands; remove only test-owned containers/images after verifying their names. Before runtime acceptance, inspect the final image for a non-root identity, no SDK/Node/source/tests/secrets, correct platform and size; reject invalid `PORT`, verify default/custom values and Production startup, test health/root responses, and confirm graceful container termination. Existing forwarded-proxy and application redirect behavior must be observed without disabling HTTPS middleware. SignalR, session continuity, transfer behavior and Render health checking also require real managed-HTTPS acceptance.

The Windows validator keeps its public PowerShell parameter contract and IIS XML/reparse-point checks, then delegates shared platform-independent artifact checks to `scripts/validate-published-artifact.mjs`. Node.js is therefore required for Windows validation preflight but is not an application runtime requirement. The same helper is used as a Linux Docker build gate and needs only Node built-in modules. Run its packaging tests with `node --test scripts/validate-published-artifact.test.mjs`; these are separate from application tests. N.4.5.5.2 subsequently corrected PowerShell provider-based artifact path resolution and the published launcher process-variable collision, as recorded in section 12.

### N.4.3 execution status

The authorized files now contain the Dockerfile, ignore rules, POSIX entrypoint, shared validator, validator tests, Windows wrapper integration, and documentation. In this Codex environment, `docker --version` and `docker compose version` returned client versions, but `docker version` and `docker info` failed because access to `npipe:////./pipe/docker_engine` was denied. `wsl --list --verbose` failed with `Wsl/E_ACCESSDENIED`. No image pull/build, image inspection, container execution, port/startup test or graceful-shutdown check was possible. Image versions/digests therefore remain unverified here. The developer's N.4.2 report that Docker Desktop and WSL acceptance passed is retained as developer-reported and does not change this session's tool access result.

TC-SEC-011 and TC-SEC-012 remain open. Before deployment, resolve provider-specific inbound proxy forwarding/trust and request-log privacy questions, configure exact allowed-host and trusted-origin values, and complete public HTTPS/WSS, health-check, access-log, resource/capacity, restart, physical-device, cross-network, and browser PWA verification. No forwarded-header trust changes are included in this packaging scope.

## 11. N.4.5.3 controlled hardening and verification boundaries

### Reverse-proxy forwarding

Forwarding is disabled unless explicitly enabled. The application defaults to `DropLink:ReverseProxy:Enabled=false` and `DropLink:ReverseProxy:ForwardLimit=1`. If enabled, configure at least one explicit proxy address or CIDR using indexed keys, for example:

```text
DropLink__ReverseProxy__Enabled=true
DropLink__ReverseProxy__KnownProxies__0=<provider-confirmed-proxy-ip>
DropLink__ReverseProxy__KnownIPNetworks__0=<provider-confirmed-proxy-cidr>
DropLink__ReverseProxy__ForwardLimit=1
```

Use only one or more verified entries; do not use both example placeholders as literal values. The two collections accept at most 16 entries each, require valid unique values, and reject unrestricted `/0` networks. `ForwardLimit` accepts 1–5. These bounds constrain configuration and header processing. Explicit enablement clears ASP.NET Core's implicit loopback trust and configures only `X-Forwarded-For` and `X-Forwarded-Proto`; header value counts must be symmetric. Forwarded host is not enabled, and exact `AllowedHosts` remains required. The blanket `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` switch is rejected. No proxy addresses are configured by this repository and forwarding must remain off for Render until the ingress source range, header sanitation, hop count/order and direct-bypass behavior are established. Synthetic integration tests do not establish provider compatibility.

### CSP and Permissions Policy

The Content Security Policy is not enforced. `DropLink:SecurityHeaders:CspReportOnly:Enabled` defaults to `false`; to opt in for a controlled local test, set it to `true` and set `DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin` to one exact HTTPS origin (for example `https://localhost:5443`). The app validates the origin and derives a same-authority `wss://` source. It sets only `Content-Security-Policy-Report-Only`, with no report endpoint. Its `style-src` includes `unsafe-inline` for existing inline presentation styles; script policy does not. A restrictive Permissions-Policy disables camera, microphone, geolocation, USB, serial, Bluetooth and display capture. Clipboard remains unspecified. Test report-only behavior in supported browsers before any separately authorized enforcement decision.

### Runtime ownership and writable state

The final Linux image uses the pinned base image tags and is built explicitly for `linux/amd64`. Runtime application files/directories are root-owned and readable by `app`; the process remains `USER app`. The image clears inherited `ASPNETCORE_HTTP_PORTS` while preserving the entrypoint's `PORT` validation/default (10000). The shared artifact is validated before Linux-only removal of `web.config`; Windows publishing retains it. PDB files remain present. A read-only root filesystem is not enabled: the observed ASP.NET Data Protection key directory `/home/app/.aspnet/DataProtection-Keys` requires write access, and there may be other framework/runtime writes. Runtime warnings report ephemeral key storage, no persistent key volume, and key material not encrypted at rest inside the container. Data Protection configuration, encryption and persistence were not changed. Framework consumers remain uncertain; ephemeral keys can make any protected payload unreadable after process restart.

### Security and release gates

The Stage 1 review found no documented Render guarantee for the exact inbound proxy ranges/header chain or for logging of WebSocket request URLs and query strings. The app's in-process ticket redaction occurs after the provider edge and does not settle edge/request log exposure. Obtain provider clarification on request URL/query visibility, WebSocket upgrade logs, operator/export access, retention and redaction before deployment. Keep `TC-SEC-011` and `TC-SEC-012` open. Do not claim production readiness, browser compatibility or a completed public-host security review.

Developer-reported N.4.4 local container acceptance remains separate from this change: it covered the earlier image, not the root-owned file and empty-port-environment changes. During N.4.5.3 on 2026-12-23, the Windows production artifact validator passed for a temporary Release publish (21 files, 1,073,884 bytes, worker `f288c3cc297d6eb11119`, 11 allowlist paths) and all 11 Windows negative checks passed, including the junction/reparse-point case. The Node packaging suite passed 15 tests and skipped 1 symbolic-link case because link creation was restricted on Windows. Debug and Release solution builds each passed with zero warnings and errors; the full backend suite passed 200/200 in each configuration. Frontend typecheck and lint passed, all 586 frontend tests passed, and the production build passed with its existing 556.65 kB minified JavaScript chunk warning. The Docker CLI was present, but both Docker Engine access and the Linux container test were blocked by the unavailable `npipe:////./pipe/docker_engine`; no image build, Linux symlink test, runtime ownership, PORT, health/static, or graceful-shutdown checks were performed. The exact Docker error was that the pipe could not be found; reading the user Docker config also returned Access is denied. Therefore the changed Dockerfile still requires the following manual checks from repository root in an environment with working Docker access:

```powershell
docker run --rm --platform linux/amd64 -v "${PWD}/scripts:/tests:ro" node:26.15.0-bookworm-slim node --test /tests/validate-published-artifact.test.mjs
docker build --platform linux/amd64 -t droplink-local:review .
docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}} {{json .Config.ExposedPorts}}' droplink-local:review
docker run --rm --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m -e PORT=10001 -p 127.0.0.1:18081:10001 droplink-local:review
```

The read-only runtime command above is an exploratory check, not an approved deployment mode; its outcome must not be used to enforce read-only root without identifying required writes. Also run default port 10000 and invalid empty, zero, nonnumeric and >65535 cases, verify health/static responses and graceful shutdown, and inspect final image file ownership/content. Do not prune unrelated Docker resources. Use the existing Windows publisher/validator for Windows artifact checks. No public deployment is authorized.

## 12. N.4.5 documentation and local security milestone closure

This closure record supersedes earlier N.4.5 evidence snapshots above where later evidence is more complete. Evidence provenance is explicit: the Docker, CSP-browser, launcher-manual, and consolidated manual-regression results below were supplied by the developer. Windows PowerShell and Node regression results were also independently executed in Codex for the N.4.5.5.2 script correction. No Render deployment or provider-specific test is represented here.

### Hardened Docker evidence (developer-reported)

The developer reports a hardened image tagged `droplink-local:hardened`, manifest-list digest `sha256:4d347f82d6ca52c6c62c533d873df24f3e5c104a9d58979b93a5e72031118533`, for `linux/amd64`, with reported size 343.29 MB. Runtime identity was `app` (UID/GID 1654); application files and directories were root-owned, and the runtime user could not write to `/app`, `/app/wwwroot`, or `DropLink.Api.dll`. Linux runtime packaging removed IIS `web.config`; the entrypoint was executable; fixed `FROM` platform warnings and the inherited HTTP_PORTS warning were eliminated by explicit build-platform selection and port configuration.

The developer reports default `PORT=10000` and custom `PORT=10001` passed; empty, invalid, zero, and oversized values exited with code 64; health, static hosting, cache policy, and security headers passed; unauthorized Host returned HTTP 400; container stop commands succeeded; default container removal was confirmed; and all 10 consolidated Docker acceptance groups passed. The reported memory (31.7 MiB of 512 MiB) and CPU (1.41%) values are individual runtime snapshots, not load tests or capacity benchmarks. Hardened-image graceful-shutdown logs were not captured. These results do not verify Render behavior or establish that the entire container filesystem is read-only.

### Production artifact and application evidence

The developer reports a fresh Windows framework-dependent .NET 10 production publish, staged validation and promotion, with the previous successful artifact retained. The latest artifact contained 21 files and 1,073,884 bytes; generated service-worker version `f288c3cc297d6eb11119`; and 11 allowlist entries. The IIS `web.config` was retained in the Windows artifact. This supersedes the earlier artifact size of 1,067,380 bytes recorded above.

The latest reported application verification is 200/200 backend tests in Debug and 200/200 in Release, frontend 586/586, and 786 unique application tests (200 backend plus 586 frontend; Debug and Release are repeated executions, not additional unique cases). Backend builds had zero warnings and errors; frontend typecheck, lint, and production build passed. The existing 556.65 kB minified JavaScript chunk warning remains. These are reported local results, not deployed production verification.

### CSP browser acceptance (developer-reported)

The developer reports local published Production acceptance at `https://localhost:5443` with trusted HTTPS, successful health/static responses, a verified `Content-Security-Policy-Report-Only` header, exact `wss://localhost:5443` policy source, no observed enforced CSP header, and verified Permissions-Policy. All 13 consolidated Chrome and Edge acceptance groups reportedly passed, including session lifecycle, SignalR, WebRTC, file/text/URL sharing, downloads, clipboard, QR, themes, multi-file sharing, drag-and-drop, cancellation, progress, PWA, and offline recovery. No unexplained application-related CSP or Permissions-Policy violations were reported. This is local browser acceptance, not deployed-environment testing or formal browser security certification. CSP remains report-only and disabled by default.

The configured policy is:

```text
default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self' wss://<configured-authority>; worker-src 'self'; manifest-src 'self'
```

`DropLink:SecurityHeaders:CspReportOnly:Enabled` defaults to `false`. When enabled, `DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin` must be one exact HTTPS origin with no credentials, non-root path, query or fragment; its authority supplies the `wss://` source. The policy is emitted only as `Content-Security-Policy-Report-Only`, with no reporting endpoint. Inline styles remain allowed for current app compatibility; inline JavaScript and `unsafe-eval` are not permitted. Permissions-Policy restricts camera, microphone, geolocation, USB, serial, Bluetooth, and display capture; clipboard directives remain unspecified. Report-only mode observes policy violations but does not actively block them.

### DEP-001 and DEP-002 closure

DEP-001 was caused by passing a relative artifact path directly to `System.IO.Path.GetFullPath`, which used the .NET process current directory rather than PowerShell's current FileSystem provider location. The validator now uses provider-aware unresolved path conversion, rejects non-FileSystem providers, resolves the supplied path once, and reuses the absolute result for normal and negative validation. Literal paths and ancestor/tree reparse-point checks remain intact.

DEP-002 was a case-insensitive PowerShell variable collision between `[switch] $Child` and `$child`. `Start-Process` could start the child before assignment failed. The process variable is now `$childProcess`; PID output, process-exit checks, and readiness polling use that variable. Parent/child architecture, launcher ownership boundaries, and visible logs remain unchanged. Automatic child termination on every possible parent failure is not implemented or claimed.

For the corrected scripts, PowerShell syntax parsing passed. The Windows packaging suite passed 20 tests and skipped one symbolic-link case because link creation was restricted. The Linux packaging run passed 14 and explicitly skipped seven Windows-specific tests. Across these runs, the unique packaging suite comprised 21 tests. The provider/process-directory mismatch was established inside the automated test. Developer-reported manual validation also passed for a relative path and 11/11 negative artifact checks. Parent readiness/PID reporting, CSP environment inheritance, occupied-port rejection, continued application health, and safe Ctrl+C shutdown were reported as successful; the developer also reported no remaining DropLink process or port listener and no unrelated process termination. All 12 consolidated manual regression groups were reported as passed. Manual checks are not added to automated test totals.

### Reconciled counts and remaining gates

The cumulative unique automated application inventory is 786 tests; the separate unique packaging inventory is 21 tests; the combined unique inventory is 807. This combines relevant verified runs and is not one simultaneous run of 807 tests. Backend Debug/Release executions do not double the unique backend count. Manual browser groups, Docker acceptance groups, and 11 negative artifact checks are separate evidence and are not counted as automated tests.

At the N.4.5 checkpoint, provider security clarification was unresolved and public deployment was not authorized. Later N.4.7 work enabled managed-edge deployment and the developer reports deploying the recovery revision. Render ingress proxy ranges, header sanitization, forwarding topology and trusted hop count remain unverified. A non-`/0` CIDR is not inherently safe; every trusted range still requires provider confirmation. Infrastructure WebSocket ticket-query logging, tracing, retention and access remain unverified. Physical-device and cross-network WebRTC connectivity remain unverified; host-only ICE limitations persist. Free-tier resource, cold-start and lifecycle limitations remain. Hardened-container graceful-shutdown log evidence is incomplete. Keep `TC-SEC-011` and `TC-SEC-012` open; do not mark DropLink production-ready.

## 13. N.4.7.1C managed-edge hosting and verification mode

`DropLink:Hosting:ManagedEdgeEnabled` and `DropLink:DeploymentVerification:Enabled` are strict Boolean settings that default to `false`. Managed-edge mode is Production-only, cannot be combined with `DropLink:ReverseProxy:Enabled=true`, and requires exact non-wildcard `AllowedHosts` plus at least one exact HTTPS SignalR trusted origin whose host is permitted. If report-only CSP is enabled, its exact HTTPS WebSocket origin must match an allowed SignalR origin. Malformed Boolean values and blanket forwarded-header enablement fail startup with sanitized configuration errors. Managed-edge mode never processes forwarded headers or fabricates request scheme, HTTPS state, or client IP; the existing direct HTTPS and explicitly trusted-proxy modes remain available.

In managed-edge mode, public HTTP-to-HTTPS redirection belongs to the configured external edge and application HTTPS redirection is skipped. The app emits `Strict-Transport-Security: max-age=2592000` without `includeSubDomains` or `preload`. This mode relies on a verified provider ingress contract and does not independently authenticate the edge. The application-to-edge hop is HTTP under Render's documented topology and is not end-to-end encrypted. Verify public redirect and HSTS pass-through before enabling normal application functionality.

With verification mode enabled, the Production static shell and `/health` remain available. Static serving still excludes reserved backend paths. After static serving and the existing shared rate limiter, a default-deny gate rejects all other dynamic functionality with a generic `503` and `Cache-Control: no-store`; it runs before request-body processing, authentication, ticket consumption, and SignalR endpoint execution. The only diagnostic is `GET`/`HEAD /deployment-verification`, available only in this mode. `GET` returns only the internal request scheme and the two enabled-mode flags. It emits `Cache-Control: no-store`, rejects query strings, and exposes no request headers, IPs, credentials, tickets, session data, or infrastructure identifiers. The existing service worker handles only `/` and `/index.html` navigations and does not cache or intercept this diagnostic.

Verification-mode configuration for a separately authorized first Render deployment is:

```text
ASPNETCORE_ENVIRONMENT=Production
DropLink__Hosting__ManagedEdgeEnabled=true
DropLink__DeploymentVerification__Enabled=true
DropLink__ReverseProxy__Enabled=false
AllowedHosts=<exact public hostname>
DropLink__SignalR__TrustedOrigins__0=https://<exact public origin>
```

Render documents TLS termination and HTTP forwarding for web services. It also documents that a Free web service cannot receive private-network requests. Its web-service IP allow-list requires Scale or Enterprise, and maintenance mode is for paid services; those features cannot be treated as Free-plan deployment isolation. Verification mode is an application gate, not an IP restriction: the shell, health route, and minimal diagnostic remain public. The deployment must use the Free plan and confirm the documented ingress path. The mode does not authenticate the edge or establish encrypted internal transport.

The default shared rate budgets remain unchanged: 5 creates/minute and 10 pairing attempts/minute per IP bucket; 120 general requests/minute per bucket and 10,000 globally; 120 authenticated operations/minute per participant; 30 progress reports/minute per participant, with an additional 60/minute shared IP cap and 5,000/minute global progress cap. Users sharing an ingress address share these IP budgets. This can cause legitimate throttling or bucket exhaustion; the limits are best-effort for a small demonstration, not fair per-client abuse prevention. Session state and authenticated SignalR registration presence remain in memory, with the current 1,000-session bound and 30-second cleanup interval. Connected sessions without either approved participant's current registration are reclaimed after 24 continuous hours, unless a nonterminal transfer remains within its bounded deadlines. Backend restart loses session state. Free-tier resource, cold-start, lifecycle, and restart loss remain limitations.

Retain the existing 30-second, 256-bit, single-use SignalR ticket bound to a session and participant. Application redaction cannot prevent the provider edge from seeing the WebSocket URL before the request reaches the app. Pre-consumption interception may impersonate the bound participant until expiry, consumption, or revocation. Upstream URL/query logging, access, retention, and redaction remain unverified; expiration and single-use behavior do not eliminate interception risk.

### Verification and rollback

The developer reports that the local Docker checks below were completed with loopback-only port binding for the `droplink-local:managed-edge` image. Repeat them after relevant image or configuration changes; they do not test the public edge. Verify direct mode and trusted-proxy regression behavior, inspect HSTS on internal HTTP responses, confirm the health/static shell, test blocked routes and WebSocket upgrades, and verify synthetic forwarding headers do not affect the diagnostic scheme or IP partition. For example:

```powershell
docker build --platform linux/amd64 -t droplink-local:edge-review .
docker run --rm -d --name droplink-edge-verify `
  -p 127.0.0.1:18080:10000 `
  -e ASPNETCORE_ENVIRONMENT=Production `
  -e DropLink__Hosting__ManagedEdgeEnabled=true `
  -e DropLink__DeploymentVerification__Enabled=true `
  -e DropLink__ReverseProxy__Enabled=false `
  -e AllowedHosts=edge-check.example.test `
  -e DropLink__SignalR__TrustedOrigins__0=https://edge-check.example.test `
  droplink-local:edge-review
curl.exe -i -H "Host: edge-check.example.test" http://127.0.0.1:18080/deployment-verification
curl.exe -i -H "Host: edge-check.example.test" http://127.0.0.1:18080/health
curl.exe -i -X POST -H "Host: edge-check.example.test" http://127.0.0.1:18080/api/sessions
curl.exe -i -H "Host: edge-check.example.test" -H "X-Forwarded-Proto: https" -H "X-Forwarded-For: 198.51.100.9" http://127.0.0.1:18080/deployment-verification
docker stop droplink-edge-verify
```

The test `.example.test` host is synthetic. The local container check does not simulate Render's public TLS edge or prove external HSTS pass-through. The live edge must then show one public HTTP-to-HTTPS redirect, HSTS on external HTTPS, exact host/origin behavior, blocked session APIs/hub, ignored spoofed forwarding headers, and sanitized logs using synthetic values only. Relevant provider documentation: [Render web services](https://render.com/docs/web-services), [Render private network](https://render.com/docs/private-network), [Render TLS](https://render.com/docs/tls), [Render inbound IP rules](https://render.com/docs/inbound-ip-rules), and [Render maintenance mode](https://render.com/docs/maintenance-mode). These pages do not establish request-log redaction or retention for this service.

Keep verification mode enabled during infrastructure acceptance. If any gate, redirect, HSTS, host, forwarding, or logging check fails, leave normal functionality disabled. Do not roll back to the pre-mode artifact as a functional Render deployment; it may loop redirects behind the HTTP edge hop. A functional rollout requires separate approval after reviewing all evidence. `TC-SEC-011` and `TC-SEC-012` remain open, and this local implementation does not establish production readiness or authorize a Render resource or deployment.

### N.4.7.1C local verification record

On 2026-12-24, the developer reported the focused managed-edge integration suite passed 53/53. The full backend solution suite passed 253/253 in Debug and 253/253 in Release; these repeated configurations represent 253 unique backend cases. Debug and Release solution builds succeeded with zero warnings and errors. Frontend typecheck, lint, all 586 tests across 49 files, and production build passed; the build continues to report the existing 556.65 kB minified JavaScript chunk warning. The packaging validator passed 20 tests and skipped one symbolic-link case because link creation was restricted. Combined unique automated inventory is 839 application tests (253 backend plus 586 frontend) and 21 packaging tests; packaging tests are separate.

The developer reports a successful Production Docker build of `droplink-local:managed-edge` for `linux/amd64`, manifest-list digest `sha256:85f7b285bb8c9820e663bbea3a05b517a0c07b6f1a0bd7c66dcbfa13fc9e6a89`. The validated Linux artifact contained 21 files and 1,084,208 bytes; its worker version was `f288c3cc297d6eb11119` with 11 allowlist entries. Local runtime acceptance used loopback-only port publication. Homepage and health returned 200, health was Healthy, and application HTTPS redirection did not occur. HSTS was `max-age=2592000`; the no-store diagnostic reported internal HTTP and both enabled flags without sensitive fields. All eight blocked dynamic paths returned 503; session creation returned a generic non-cacheable 503. Synthetic forwarding headers did not alter the observed scheme, and an untrusted Host returned 400. All eight invalid startup configurations were rejected with expected validation exceptions and exit code 139. Test containers were stopped and removed.

An initial WebSocket upgrade attempt returned an unexpected 403 without HSTS or `Cache-Control: no-store`; its root cause is unconfirmed and the result was not reproduced in the controlled retest. The developer reports that the retest used explicit environment configuration, verified image identity, a different loopback port, proxy bypass, and verbose request inspection. Requests with trusted and untrusted Origins both returned 503, `Cache-Control: no-store`, and `Strict-Transport-Security: max-age=2592000`. No WebSocket connection was established. This verifies local verification-gate isolation, not authenticated SignalR connectivity.

The developer reports a resource snapshot of 32.86 MiB memory against a 512 MiB limit and 1.08% CPU. This is a point-in-time observation, not load testing or capacity validation. Fresh NuGet and npm audits reported zero vulnerabilities (exit 0). These manual Docker, audit, and regression results were supplied by the developer and were not independently rerun during this documentation update.

The first focused pre-change HTTP security run failed 1/29 because Windows EventLog source access was denied. Re-running with process-local `Logging__EventLog__LogLevel__Default=None` passed 29/29. This temporary process setting was restored after each test command; no machine or repository logging configuration changed. Test-host Data Protection also emitted DPAPI/key-directory access warnings in an unsuccessful diagnostic run; no permissions were changed. The local Docker runtime is now verified for the reported acceptance scope, but Render ingress, public redirects, external HSTS pass-through, provider logs, authenticated public WSS, physical-device connectivity, and normal functionality on a deployed service remain unverified. Runtime observations still report ephemeral Data Protection keys, no persistent key volume, and key material not encrypted at rest inside the container; framework consumers remain uncertain. Free-tier resource/lifecycle limitations and the existing JavaScript bundle warning remain. `TC-SEC-011` and `TC-SEC-012` remain open; this evidence does not establish production readiness.

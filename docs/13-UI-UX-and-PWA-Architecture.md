# DropLink UI/UX 2.0 — SVG-first Architecture

Version: 2.0 (architecture proposal)
Status: Draft — K.1 specification; implementation not started
Creative direction: **Premium Gradient Vector — Interactive Playful Futurism**

## 1. Scope, objectives and non-goals

This document defines the proposed SVG-first visual architecture for the DropLink frontend. Its objectives are to establish a distinct premium vector identity, provide reusable state-driven artwork and motion guidance, preserve the product’s accessibility and security boundaries, and guide Phase 10 implementation. It does not change product requirements, session or transfer state machines, authorization, completion semantics, or security controls. The v1 PNG-based visual implementation and specification remain preserved on the local `archive/ui-ux-v1` branch. The active v2 branch starts from the completed Phase 1–9 baseline.

The goal is a memorable, premium, expressive and professional sharing experience that remains clear and approachable across devices. Avoid generic administration layouts, excessive cards, noisy decoration and heavy glass effects. The product tagline remains **Connect. Share. Done.**

Non-goals for K.1 include implementing the mascot, changing application behavior, introducing dependencies, changing backend or protocol code, implementing PWA functionality, or asserting that browser/device verification has passed.

## 2. Authority and status conventions

Documents `docs/01` through `docs/12` remain authoritative for product, lifecycle, security, WebRTC and transfer behavior. This visual specification is subordinate to them. Existing session, local WebRTC and transfer contracts are the only sources for application-state feedback.

The character, visual presets, timing values and performance budgets below are proposed design guidance until implemented, measured and accepted. They are not new domain states, transfer rules, security controls or compatibility claims. Browser animation and illustration must never act as the source of truth.

## 3. Creative principles

1. **Premium vector identity:** use genuine, hand-authored SVG geometry, expressive gradients and precise shapes. Do not embed PNG/JPEG art in SVG.
2. **One recognizable character:** keep Droppy’s silhouette and visual identity consistent through every expression and pose.
3. **State is truthful:** artwork reflects existing authoritative backend state or explicitly local state, and does not imply a stronger condition.
4. **Motion serves the task:** controls remain immediately usable; no animation blocks approval, consent, cancellation, copying, downloading or closure.
5. **Clear, not crowded:** illustrations support the content hierarchy and never compete with codes, consent choices, progress or recovery actions.
6. **Accessible and responsive:** semantic HTML, visible focus, keyboard access, readable contrast, reduced motion and natural scrolling are requirements.
7. **Local and lightweight:** use inline SVG, CSS and local fonts/assets; no external runtime art or paid service.

## 4. Droppy character architecture

Droppy is a rounded futuristic courier robot with a lavender-and-white body, dark digital visor, expressive cyan eyes, purple scarf, cyan antenna and ear accents, purple/teal chain-link chest emblem, floating thruster and rounded arms. Accessories can include a parcel, message, link or clock. Preserve the established character identity while drawing a vector design; this specification does not authorize artwork generation.

Use one reusable React SVG component and shared character geometry. Change expression paths, group transforms and accessory visibility for presentation presets rather than maintaining a complete copy of the character for each state. Avoid adding parts solely to animate them if doing so damages silhouette quality or makes the face harder to read.

## 5. SVG coordinate, layering and definition conventions

The approved initial coordinate system is `viewBox="0 0 400 460"`. Use `preserveAspectRatio="xMidYMid meet"`, intrinsic dimensions/aspect ratio, and safe margins around the antenna, arms, scarf tail, thruster and props. Size the SVG responsively with CSS; do not crop the character to fill a box.

Recommended back-to-front layer order:

1. Decorative background marks (outside the character where possible).
2. Thruster and rear accessories.
3. Body and chest emblem.
4. Rear arm/hand groups.
5. Scarf tail, then scarf body.
6. Head and antenna/ear accents.
7. Visor, eyes, mouth and facial accents.
8. Foreground arms/hands and held accessory.

Each independently animated part belongs in a named `<g>` with a stable local pivot. Use SVG transform origins that are explicit and verified across target browsers (for example, CSS `transform-box: fill-box` with a part-specific `transform-origin`). Keep illustration motion in local coordinates, separate from layout animation.

Place reusable gradients, masks and clip paths under the root SVG `<defs>`. Generate instance-specific definition IDs with React `useId()` and reference those IDs only within the owning SVG instance. Never hard-code IDs that collide when two illustrations render. Prefer gradient stops driven by semantic CSS variables. Avoid expensive filters and external references. All new mascot/decorative art is vector geometry; no embedded raster data or data URLs.

## 6. Typed presentation presets

Presentation intent is not application lifecycle state. A future UI module may use a finite preset contract and a curated preset table, conceptually:

| Presentation dimension | Proposed values |
|---|---|
| Expression | `friendly`, `curious`, `attentive`, `focused`, `concerned`, `celebrating`, `neutral` |
| Pose | `rest`, `wave`, `wait`, `present`, `connect`, `send`, `receive`, `finalize` |
| Gesture | `none`, `wave`, `point`, `present`, `cheer` |
| Accessory | `none`, `parcel`, `message`, `link`, `clock` |

Expose only curated presets such as `welcome`, `waiting`, `approval`, `connecting`, `connected`, `sending`, `receiving`, `finalizing`, `completed`, `cancelled`, `concerned`, `offline` and `neutral`. A presentation mapping selects the dimensions for a preset; screens should not construct arbitrary combinations. Selection derives from existing app state at the presentation boundary. Do not add these preset names to session or transfer reducers.

## 7. Animation architecture

Use CSS classes, custom properties and SVG group transforms. Prefer `transform`, opacity and short stroke-dash effects on decorative paths. Avoid per-frame React state, continuous JavaScript loops, layout-affecting animation, flashing and large blur/filter regions. No new animation library is selected; Motion for React and Lucide React remain deferred.

These are **provisional timing targets**, including delays:

| Motion | Candidate duration | Trigger and ownership |
|---|---:|---|
| Screen entrance | 240–360 ms | A real view change; owned by the view. Exit must not delay unmount or action availability. |
| Button/input feedback | 100–160 ms | Native hover/focus/press, not a prerequisite to activation. |
| Blink | 120–180 ms | A finite presentation cue; not a perpetual timer. |
| Eye glance | 200–350 ms | One finite expression cue. |
| Wave | 600–900 ms | Welcome/approval preset, one sequence. |
| Body/scarf settle | 600–1,200 ms | A preset change, one sequence. |
| Linking-path accent | 800–1,400 ms | Actual Connecting state only; decorative, with no progress percentage. |
| Completion accent | 700–1,200 ms | Existing authoritative completion condition only; never delays controls. |
| Theme transition | 160–220 ms | CSS token change only; must not restart character state animation. |

Every nonessential automatic sequence must settle within five seconds, including delays and repetitions, unless a separately approved accessible pause control is provided. Avoid infinite idle motion. `prefers-reduced-motion: reduce` disables nonessential movement and transitions while preserving immediate, perceivable state changes. CSS animation should follow the element’s lifecycle; do not use timer loops. Do not key/remount application providers, controllers or transfer owners to retrigger animation. Countdown ticks, progress updates, ordinary rerenders and theme changes must not restart unrelated state animations.

## 8. Truthful application-state-to-visual mapping

| Existing source state | Proposed preset | Truth and action constraints |
|---|---|---|
| No active session | `welcome` | Friendly welcome; create/join actions remain primary. |
| Creator `WaitingForPeer`, code unexpired | `waiting` | Show the actual six-digit code, expiry and Copy action; preserve leading zeroes. |
| Creator code locally expired | `concerned` or subdued `waiting` | Hide code under existing rules; describe code expiry, not session expiry unless the backend confirms it. |
| Joiner `AwaitingApproval`, Pending | `waiting` | Approval is pending; do not imply connection. Keep withdrawal and existing refresh/recovery. |
| Creator `AwaitingApproval` with current pending participant | `approval` | Explain explicit approval and that participant identity is not independently known. No invented device data or countdown. |
| Session `Connecting` | `connecting` | Show backend lifecycle and local WebRTC/DataChannel stages distinctly. No fabricated percentage. |
| Local WebRTC is ready but peer/backend confirmation is pending | `connecting` | Explain local readiness/peer confirmation; do not say the session is fully connected. |
| Backend `Connected` and local WebRTC/DataChannel healthy | `connected` | Healthy connected presentation and brief celebration. Both conditions are required. |
| Backend `Connected`, local WebRTC interrupted/failed/not ready | `concerned` or `connecting` | State that backend and local transport disagree; never show healthy art. |
| Transfer `Requested`, sender | `waiting` | Await receiver decision; cancellation remains available. No content has been sent. |
| Transfer `Requested`, receiver | `approval` | Explicit receiver consent; rejection remains available; no transmission before acceptance. |
| Transfer `Accepted` | `connecting` or `waiting` | Acceptance alone is not proof that bytes are moving. |
| Transfer `Transferring`, sender | `sending` | Animate only from actual sender-local progress and identify it as locally sent, not confirmed delivery. |
| Transfer `Transferring`, receiver | `receiving` | Animate only from actual receiver-local validated progress; distinguish it from participant-reported backend bytes. |
| Transfer `Verifying` or actual local finalizing phase | `finalizing` | Do not celebrate while validation/acknowledgement is pending. |
| Transfer `Completed` under existing completion semantics | `completed` | Celebrate only the existing authoritative completion result. Do not imply browser save/copy occurred. |
| Transfer `Rejected` or `Cancelled` | `cancelled` or neutral | Explain the actual outcome. Intentional cancellation/withdrawal is neutral, not failure. |
| Session `Closed` or user-intended closure | `neutral` | Use a friendly return-to-start presentation, not an error pose. |
| Session `Expired` / `Failed`, authorization loss, invalidation | `concerned` | Use existing safe reason and valid recovery only. No automatic restore/retry. |
| SignalR unavailable | `concerned` or neutral status | Show live-update availability separately; it does not establish peer failure or session invalidity. |
| Backend health unavailable | `offline`-style presentation | A failed health check is evidence only that the check failed; it does not prove the device is offline. |
| Browser network hint | Optional explanatory text only | `navigator.onLine` is a hint, not proof of backend or peer reachability. |

Progress art must not send/process content. Visual progress derives from the existing local progress source and preserves the distinction between sender-local, receiver-local and backend participant-reported values. An assembly or local verification event does not by itself mean authoritative transfer completion. A completed file is not automatically downloaded, and text/link content is not automatically copied.

## 9. Theme and semantic design tokens

Daylight, Midnight and System remain the theme preferences. Preserve the existing theme storage key when theme infrastructure is reused; it stores only the non-sensitive theme preference. Use local/system fonts.

| Token group | Suggested semantic tokens | Starting values / notes |
|---|---|---|
| Canvas and surfaces | `--dl-canvas`, `--dl-surface`, `--dl-surface-raised`, `--dl-surface-soft` | Daylight `#F7F5FF`; Midnight `#111022`; surfaces must be distinct in each theme. |
| Text | `--dl-ink`, `--dl-ink-secondary`, `--dl-ink-muted` | Validate pairs for WCAG contrast; do not use pale accent colors for small text by default. |
| Brand/action | `--dl-brand`, `--dl-brand-hover`, `--dl-on-brand`, `--dl-brand-soft` | Primary `#7959E8`; lavender `#A78BFA`. |
| Accent | `--dl-mint`, `--dl-gold` | Mint `#2DD4BF`; gold `#FFD166`; generally decorative until contrast is measured. |
| Status | `--dl-success`, `--dl-warning`, `--dl-danger`, matching soft surfaces | Always pair status color with text/icon/shape. |
| Focus/border | `--dl-focus`, `--dl-border`, `--dl-border-strong` | Strong visible focus and sufficient non-text contrast. |
| Illustration | `--dl-droppy-*`, semantic gradient stops | SVG uses the same theme-aware brand/status variables; gradients never encode unconfirmed status. |
| Type/spacing/shape | `--dl-font-*`, spacing scale, radius scale, shadows | Keep display hierarchy expressive and controls readable. |
| Motion | `--dl-motion-quick`, `--dl-motion-standard`, `--dl-motion-emphasis`, easing tokens | Candidate ranges in §7; reduced motion overrides nonessential motion. |

These colors are creative starting points, not validated combinations. Check contrast in both themes; target WCAG 2.2 AA 4.5:1 for normal text and 3:1 for large text and essential UI graphics. Use darker semantic text/on-accent alternatives where the lavender, mint or gold fails. Do not rely on hue alone for status.

## 10. Application shell and screen architecture

Keep existing React state ownership and feature boundaries. Rebuild presentation around the user’s task, not new routes or a new global store.

| Area | Visual hierarchy and preserved behavior |
|---|---|
| Application shell | Brand, accessible theme selector, active session experience and compact backend health. Keep provider composition stable. |
| Welcome/create/join | Purpose and tagline, create/join actions, six-digit input, existing browser capability preflight and safe errors. |
| Creator waiting | Code and expiry first, then copy, refresh and close actions. |
| Joiner waiting | Approval-pending explanation, withdrawal and existing live-update recovery. |
| Peer approval | Current request summary, explicit Approve/Reject and existing close/refresh safeguards. |
| Connecting/connected | Backend, SignalR, local WebRTC and DataChannel truth remain distinct; sharing workspace remains functional. |
| File/text/link sharing | Preserve type selection, validation, request/admission, receiver consent and cancellation. |
| Progress/finalization | Preserve actual sender/receiver progress, phase, verification and terminal semantics. |
| Received-content collection | Preserve explicit download/copy/remove controls and ownership; keep links inert. |
| Recovery/interruption (historical K.7 presentation scope) | K.7 did not add retries, reconnects, renegotiation or session restoration. Later D.5/D.6 work added bounded provider-level recovery and an explicit retry action; there is no automatic recovery restart after exhaustion. Full-page reload does not restore a session, and transfer resumption/replay remains unsupported. |
| Offline | Explain the verified unavailable condition; do not imply peer sharing works offline. |

## 11. Responsive behavior

Use natural document flow and scrolling. At 320/375 px, keep a single-column layout, controls and essential information ahead of decoration, readable codes and sufficiently large touch targets. At 768 px, choose a compact stacked or balanced layout based on available content. At 1440 px, use a restrained two-column composition only where it improves task hierarchy. Do not clip the character, controls, errors or long labels; do not impose fixed heights that hide content. Test all four widths in both themes.

## 12. Accessibility and semantics

- Keep controls and headings as semantic HTML; mascot parts are not independent controls.
- Decorative SVG uses `aria-hidden="true"`, is not focusable and does not intercept pointer input.
- Meaningful standalone art may use `role="img"` with a concise title/description when it adds information beyond adjacent text.
- Use instance-unique SVG IDs for gradients/masks/clips. Check duplicate IDs with multiple Droppys rendered together.
- Preserve logical tab order, keyboard activation, visible focus, readable contrast and existing status/error announcements.
- Pair colors with text or icons. Do not announce per-second countdown changes.
- Respect `prefers-reduced-motion`; test default and reduced-motion modes in both themes.
- Avoid flashing, excessive motion, animation-driven layout shifts and inaccessible pause requirements by using finite one-shot animation.
- Keep the whole viewBox visible at responsive sizes and verify text alternatives do not repeat nearby status.

## 13. Provisional performance budgets

Budgets below are engineering targets for later baseline measurement and representative browser profiling, not measured results or reasons to compromise accessibility or character recognition.

| Measure | Provisional target | Measurement approach |
|---|---:|---|
| Core Droppy SVG/TSX source | ≤25 KB uncompressed; aim ≤15 KB gzip contribution | Build output and source accounting after K.2. |
| SVG element count | Aim ≤120 nodes for base character | Count rendered SVG nodes; raise only with documented visual/accessibility need. |
| Simultaneous animated SVG nodes | Aim ≤12 | Inspect each preset and profile on representative mobile devices. |
| Mascot instances | One full mascot per view; at most two only for a justified composition | Inspect rendered DOM per screen. |
| New vector/motion JavaScript | Aim ≤25 KB gzip over Phase 9 baseline | Compare same build settings before/after; do not raise Vite’s warning threshold. |
| New motion CSS | Aim ≤10 KB gzip over baseline | Inspect production CSS output. |
| External runtime requests | Zero illustration/font/CDN requests | Browser network inspection. |
| Layout stability | No illustration-driven layout shift | Browser performance/layout-shift inspection at target widths. |

Avoid continuous filters, oversized repaint regions, per-frame React renders and unbounded SVG complexity. Keep Vite’s existing chunk warning threshold unchanged. Initial performance measurements and supported-browser profile remain to be established.

## 14. Testing strategy

Preserve Phase 1–9 functional, security and transfer regression coverage. Future focused tests should cover:

- Curated preset mapping from actual session, local WebRTC and transfer state.
- No connected/completed celebration before the required real state conditions.
- Correct sender-local and receiver-local progress semantics; no false delivery claims.
- `useId()`-scoped definitions with multiple instances and no duplicate SVG IDs.
- Decorative/meaningful SVG accessibility behavior.
- Reduced-motion behavior and finite animation classes.
- Theme changes without session/provider reset or state-animation restart.
- Responsive layouts, viewBox containment and no horizontal overflow at 320, 375, 768 and 1440 px.
- Animation cleanup/unmount without changing provider/controller/transfer ownership.
- Existing authorization, approval, consent, cancellation, expiry, validation, completion, safe-rendering and credential-storage tests remain intact.

Manual browser checks should include both participants, both themes, keyboard/focus, reduced motion, interruption/recovery, actual completed transfer states, responsive widths, storage inspection and network inspection. Automated tests do not establish real-browser/device performance or acceptance.

## 15. Functional and security preservation

The visual layer must preserve explicit creator approval, explicit receiver consent, current participant permissions, credential ownership, session/transfer lifecycle rules, resource limits, cancellation, reconciliation, completion verification and received-content ownership. It must not put credentials, pairing codes outside their intended screen, tickets, SDP, ICE candidates, network addresses or shared content into SVG attributes, animation state, logs or diagnostics.

The backend remains authoritative for lifecycle and admission. SignalR availability is not peer connectivity. Local WebRTC/DataChannel readiness is not the same as backend lifecycle. The backend cannot inspect peer content chunks or prove receiver assembly. Local send progress is not confirmed delivery. Receiver-local validation is not a guarantee that the peer received or saved the content. Do not claim malware scanning, guaranteed connectivity, guaranteed saving, forensic memory erasure or protection against compromised endpoints.

No visual work changes transport, authorization or state behavior. No database, paid infrastructure or new dependency is selected.

## 16. PWA and offline security boundaries

PWA work is deferred to K.9 and requires separate approval. A future service worker may cache only reviewed, versioned static shell assets. It must not cache session credentials, pairing codes, connection tickets, authenticated API responses, SignalR traffic, transferred files, shared text/links or received-content collections. Do not persist session or transfer state for offline restoration. An offline shell may explain service/network availability; it must not imply that peer sharing works without required connectivity.

## 17. Archived foundation reuse

The v1 implementation is preserved at local commit `de479846811124a6415cf62e9d267ff5458bda3a` on `archive/ui-ux-v1`; this branch remains unpublished. During their respective approved implementation tasks, selectively reuse/adapt:

- `frontend/src/features/theme/ThemeProvider.tsx`, `themeContracts.ts`, `themeContext.ts`, `useTheme.ts`, `ThemeSelector.tsx`.
- `frontend/public/theme-bootstrap.js` and the existing theme preference key.
- `frontend/src/shared/ui/Button.tsx`, `Alert.tsx`, `StatusIndicator.tsx`, `ProgressIndicator.tsx` and their tests.
- Semantic token, focus and reduced-motion ideas from `frontend/src/index.css`.
- Functional regression tests from the archived app/session/transfer suites.

Do not bulk-copy v1 PNG art, welcome art or its entire stylesheet. Preserve behavior tests while deliberately adapting presentation assertions. These files are not copied as part of K.1.

## 18. Revised Phase 10 roadmap

| Task | Objective and boundaries | Dependencies and verification | Principal risks |
|---|---|---|---|
| K.0 — Preservation and visual restart | Complete; v1 archived locally, v2 starts from Phase 9 baseline. | Verify branch/checkpoint integrity. | Losing pending/untracked work. |
| K.1 — Creative direction and SVG architecture | This document only. | Approved visual/technical baseline; documentation consistency. | Turning proposals into lifecycle requirements. |
| K.2 — Original vector Droppy character and animation system | Genuine reusable SVG geometry and curated presets. | K.1; test IDs, expressions, reduced motion, responsive containment and cleanup. | Complexity, readability, perf and character fidelity. |
| K.3 — Animated design system and brand identity | Theme tokens, local vector brand assets, shared accessible components. | K.2; contrast, keyboard, theme tests, production bundle comparison. | Contrast regression or broad token churn. |
| K.4 — Interactive welcome experience | SVG-first shell and create/join presentation. | K.3; preserve entry, preflight and health behavior. | Provider remount or obstructed validation. |
| K.5 — Animated pairing and connection experience | Waiting, approval, connection, interruption and terminal presentation. | K.4; state-to-art, authorization and lifecycle tests. | False approval/connectivity cues. |
| K.6 — Animated content-sharing workspace | File/text/link, consent, measured progress, completion and received items. | K.5; transfer regression suite and browser checks. | False progress/completion or consent regression. |
| K.7 — Recovery, interruption and offline experiences | Consistent safe failure and offline explanations. | K.5–K.6; valid recovery and no auto-retry tests. | Claiming offline sharing or automatic recovery. |
| K.8 — Responsive design, accessibility and performance | Consolidated responsive, motion and performance validation. | K.2–K.7; width/theme/motion/bundle profiling. | Mobile overflow or costly rendering. |
| K.9 — Progressive Web App | Minimal static-shell PWA and offline experience. | K.8 and separate approval; cache exclusion tests. | Persisting sensitive data or implying offline transfer. |
| K.10 — Final verification and closure | Full regression, audits, manual acceptance and docs closure. | K.0–K.9; actual results and review. | Unsupported browser/production claims. |

Each implementation task requires its own scope approval. Roadmap entries do not authorize implementation.

## 19. Known limitations and unresolved decisions

- No v2 SVG artwork, animation, theme implementation or PWA behavior has been created by K.1.
- Droppy’s exact vector silhouette, expression geometry, gradient details and developer visual acceptance remain for K.2.
- Candidate colors and contrast pairings need measurement in both themes.
- SVG node/source budgets need comparison with the Phase 9 build before adoption as release gates.
- Supported browser behavior for SVG transforms and animation requires manual profiling.
- Responsive, reduced-motion, keyboard and screen-reader behavior remain unverified for v2.
- Browser connectivity, physical-device/network performance and production-host behavior are not established by this specification.
- Motion for React, Lucide React, external asset providers, PNG fallback and paid services are not selected.

## 20. K.3 implementation status

K.3 implements a CSS-token based shell with Daylight, Midnight and System themes. The existing `droplink.theme.v1` preference is the only newly persisted application data. `theme-bootstrap.js` applies stored/system preference before React renders; `ThemeProvider` owns live preference state, storage fallback, OS change handling and browser theme-color updates. It wraps the existing `SessionProvider` without changing its key or lifecycle.

The SVG-first brand mark and favicon use a local purple/teal interconnected-link motif. The shell includes a compact header and accessible three-choice native radio selector, responsive main content, existing backend-health presentation and a minimal footer. Shared UI primitives use semantic theme classes. Native CSS transitions and a finite shell entrance respect reduced-motion preferences. No external assets or dependencies were added.

K.2 mascot refinement remains deferred; this K.3 shell does not integrate or alter Droppy. Automated theme and application regression tests pass. Manual browser, contrast measurement and assistive-technology acceptance remain outstanding. The production JavaScript bundle is 502.72 kB minified and Vite warns above its 500 kB threshold; track bundle profiling and optimization in K.8 without changing the warning threshold here.

## 21. Earlier K.1 status

K.1 establishes the documentation baseline only. The v1 PNG-based implementation remains recoverable on the local archive branch. The v2 application source remains at the Phase 1–9 baseline. No SVG or animation implementation, dependency change, build, automated test, accessibility audit or browser verification is claimed here.

## 22. K.4 welcome and entry implementation

K.4 applies the K.3 semantic tokens to the session entry experience. The welcome hierarchy presents Secure cross-device sharing, Connect. Share. Done. and a concise description of file, text and link sharing. Create and Join actions use responsive theme-aware surfaces and original inline SVG symbols. The pairing-code field retains its existing six-digit validation, leading-zero support, native keyboard and paste behavior, capability gating, error messaging and session calls.

The entry section explains the three steps: connect devices, choose what to share, and transfer securely. Backend status remains a participant-invoked health check and appears as a compact live status with an unobtrusive retry action. CSS provides finite entry/card entrance, hover and press feedback; reduced-motion preferences disable nonessential motion. Session, authorization, transport and transfer behavior are unchanged. Browser visual, contrast and assistive-technology acceptance remain manual follow-up.

## 23. K.5 pairing and connection implementation

K.5 applies the K.3 semantic theme tokens and K.4 interaction styling to creator waiting, joiner approval waiting, peer approval and session status presentations. Pairing code expiry, copy fallback, participant-bound approval, operation guards, withdrawal, refresh, close and recovery behavior remain owned by their existing components and are unchanged. Connection status keeps server session state and local WebRTC/DataChannel readiness distinct; the decorative inline SVG shows no percentage or inferred success. Finite CSS entrance and waiting/link cues respect reduced-motion preferences. No transfer workspace changes are included.

## 24. K.6 content-sharing workspace implementation

K.6 applies semantic Daylight and Midnight tokens to the existing single-item File, Text and Link sharing controls, consent request, transfer status/progress and received-content collection. Selection, validation, limits, explicit Accept/Reject consent, cancellation guards, byte/progress reporting, completion wording, inert link rendering, item actions and retention remain governed by existing behavior. Presentation does not infer delivery from sender-local progress or add speed/ETA claims. The transfer components use responsive theme-aware surfaces and CSS feedback with the global reduced-motion policy. No transfer engine or protocol changes are part of K.6.

## 25. K.7 recovery and offline presentation

K.7 styles the existing safe session errors, terminal outcomes, recovery controls and application error boundary with semantic theme surfaces and status colors. The shell includes a passive browser connectivity hint driven by online/offline events. It is explicitly only a browser hint and does not establish backend or peer availability, initiate checks, or trigger retries. Existing recovery actions remain user initiated; interrupted transfer resumption is not claimed. No service worker or cache behavior is introduced.

## 26. K.8 consolidated polish and performance review

K.8 adds responsive presentation refinements for compact content-type controls, narrow viewport spacing, long transfer metadata wrapping, numeric progress readability and minimum control height. Shared theme surfaces and reduced-motion rules remain the presentation baseline. These changes are based on static review and automated jsdom tests; no real-browser viewport, screen-reader or contrast audit was available, so WCAG conformance is not claimed.

A fresh baseline and final production build both measured JavaScript at 503.40 kB minified (135.93 kB gzip); CSS increased from 37.39 kB to 38.19 kB minified (8.30 to 8.45 kB gzip). No safe bundle reduction was identified from presentation-only edits. The current dependency graph includes React/React DOM and SignalR client functionality; the available environment has no installed bundle analyzer or browser executable to attribute exact byte contributions. Meaningful chunk reduction may require a separately reviewed build architecture proposal. npm audit could not reach the npm registry advisory endpoint in this environment.

## 27. K.9 progressive web application

The PWA uses the local manifest, original local raster installation icons generated from the DropLink link motif, and a native service worker emitted only in production builds. A Vite build hook creates an exact list of generated root HTML, hashed JS/CSS, manifest, offline page, bootstrap script, favicon and three icon URLs. A SHA-256 digest over the listed build contents determines the cache version.

The worker precaches only that list and validates successful, non-redirected same-origin responses with expected media types before completion; failed installation deletes its partial cache. Fetch handling is exact-origin and GET-only. Query/hash, Authorization/observable Cookie headers, external, unknown, API, health, hub, blob and non-GET requests remain excluded. Eligible same-origin document navigations to `/` and `/index.html` may have the browser-native `credentials: include` mode; the original request is forwarded unchanged. Credential-including non-navigation requests remain excluded. Navigation network responses are never written to Cache Storage. After navigation network failure, the worker returns the precached `/offline.html`; a missing offline entry or cache-open/match failure returns `Response.error()`. No fetch handler writes runtime responses. No skipWaiting, client takeover, forced reload, sync, push or queue is used. Activation removes only older droplink-shell- caches.

Deployment assumes the app is hosted at the origin root with service-worker scope / and HTTPS (localhost is suitable for development testing). The registration module checks production mode and service-worker support. Install prompts and maskable icon handling vary across browsers; the app remains usable without installation. No active session or transfer state is cached or restored.

## 28. K.10 verification and Phase 10 closure

Developer-reported manual acceptance: K.8.1 passed 29 consolidated browser checks. K.9.2 passed 20 PWA browser checks, including install, standalone launch, offline fallback, cache exclusions, update continuity, obsolete-cache cleanup and development isolation. These are developer-reported results and were not independently repeated during K.10.

K.10 automated frontend verification passed typecheck, lint, all 42 test files (457 tests), and production build. The generated bundle is 503.63 kB minified JavaScript (136.04 kB gzip), above Vite's 500 kB warning threshold. The developer subsequently reported `npm audit --audit-level=low` found zero vulnerabilities. The developer also reported the NuGet vulnerability audit found no vulnerable packages across all five backend projects, with restore and build succeeding. These dependency audit results were completed outside the restricted Codex environment.

Remaining limitations: the JavaScript bundle warning; formal accessibility and assistive-technology verification; physical cross-device and cross-network testing; production HTTPS/service-worker hosting verification; and deferred Droppy refinement and integration. No full WCAG compliance, universal browser support, guaranteed connectivity, or production readiness is claimed. No Phase 11 work is authorized by this closure.

## 29. Phase 12 offline navigation correction

The M.7.3.2 correction permits the two approved same-origin application document routes to reach the network-first navigation handler despite native `credentials: include`. It does not broaden eligibility for non-navigation requests and does not cache navigation network responses. The fallback lookup is awaited and safely returns the existing precached offline document, or `Response.error()` if the entry is missing or Cache Storage access fails. The offline retry action is a native same-origin root link; this avoids an inline event handler but does not establish deployed CSP enforcement. The expanded worker suite uses a controlled VM and the actual worker source. The developer confirmed browser acceptance for both offline failure cases, retry navigation, application recovery, core sharing and cache isolation. Browser/version details and production hosting verification remain unavailable; see [Security and Testing](15-Security-and-Testing.md).

## D.6 session recovery presentation

The session status surface distinguishes logical session validity, authoritative transport readiness, local peer readiness, and SignalR availability. Retry connection remains available for a valid interrupted session as a fresh server-eligibility check; cached ineligibility does not claim that another attempt is permitted. Status refresh and control-plane reconnect remain available after recovery exhaustion. Terminal state takes precedence. Foreground browser restoration reconciles through SessionProvider and does not itself claim connectivity: completion of a status-read routine is not transport recovery. Recovery diagnostics distinguish read/operation outcomes from actual bilateral Ready recovery and omit identifiers and private request data. Sharing controls and receiver acceptance require authoritative Ready, the current locally ready peer, and available SignalR control communication. D.7 stops active channel work on interruption, retains unsent queue files and local drafts, and exposes exact-transfer reconciliation. A failed interrupted transfer is not retried. Remaining files stay paused until authoritative active-transfer settlement and explicit Continue; no transfer is automatically submitted, resumed, or replayed. Previously retained received content remains under its existing owner and cleanup rules.

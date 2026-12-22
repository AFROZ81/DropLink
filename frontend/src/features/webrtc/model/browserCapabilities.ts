/** Browser globals inspected without constructing APIs or performing browser actions. */
export interface BrowserCapabilityEnvironment {
  readonly RTCPeerConnection?: unknown;
  readonly WebSocket?: unknown;
  readonly fetch?: unknown;
  readonly AbortController?: unknown;
  readonly Blob?: unknown;
  readonly File?: unknown;
  readonly TextEncoder?: unknown;
  readonly TextDecoder?: unknown;
  readonly crypto?: unknown;
  readonly URL?: unknown;
  readonly clipboard?: unknown;
  readonly serviceWorker?: unknown;
  readonly caches?: unknown;
  readonly localStorage?: unknown;
  readonly matchMedia?: unknown;
  readonly DataTransfer?: unknown;
}

export interface BrowserCapabilityAssessment {
  readonly supported: boolean;
  readonly missing: readonly string[];
  readonly fileSelectionSupported: boolean;
}

/**
 * Returns the native constructor when it is exposed as a callable browser API.
 * This is an availability check only; it does not guarantee successful construction
 * or connectivity, and it never creates a peer connection or requests permissions.
 */
export function hasRequiredWebRtcCapabilities(
  environment: BrowserCapabilityEnvironment | null = getBrowserEnvironment(),
): boolean {
  try {
    const candidate = environment?.RTCPeerConnection;
    return typeof candidate === "function";
  } catch {
    return false;
  }
}

/** Checks session/content APIs without constructing them or making a request. */
export function inspectBrowserCapabilities(
  environment: BrowserCapabilityEnvironment | null = getBrowserEnvironment(),
): BrowserCapabilityAssessment {
  const missing: string[] = [];
  let fileSelectionSupported = false;
  try {
    if (!isCallable(environment?.RTCPeerConnection)) missing.push("WebRTC peer connections");
    if (!isCallable(environment?.WebSocket)) missing.push("WebSocket live updates");
    if (!isCallable(environment?.fetch)) missing.push("Fetch requests");
    if (!isCallable(environment?.AbortController)) missing.push("request cancellation");
    if (!hasBlobArrayBuffer(environment?.Blob)) missing.push("Blob byte access");
    if (!isCallable(environment?.TextEncoder) || !isCallable(environment?.TextDecoder))
      missing.push("UTF-8 text encoding");
    if (!hasRandomUuid(environment?.crypto)) missing.push("secure transfer identifiers");
    fileSelectionSupported = isCallable(environment?.File);
  } catch {
    missing.push("browser capability access");
  }
  return { supported: missing.length === 0, missing, fileSelectionSupported };
}

export function unsupportedBrowserMessage(assessment: BrowserCapabilityAssessment): string {
  if (assessment.supported) return "";
  return `DropLink needs ${assessment.missing.join(", ")} to create or join a session. Open it in an up-to-date browser with WebRTC, WebSocket, Fetch, request cancellation, and secure random identifiers.`;
}

/** Gets the native constructor after applying the shared availability check. */
export function getNativePeerConnectionConstructor(): typeof RTCPeerConnection | null {
  try {
    if (!hasRequiredWebRtcCapabilities()) return null;
    return globalThis.RTCPeerConnection;
  } catch {
    return null;
  }
}

function getBrowserEnvironment(): BrowserCapabilityEnvironment | null {
  try {
    return typeof globalThis === "undefined" ? null : globalThis;
  } catch {
    return null;
  }
}

function isCallable(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

function hasBlobArrayBuffer(value: unknown): boolean {
  if (!isCallable(value)) return false;
  const prototype = (value as { readonly prototype?: unknown }).prototype;
  return prototype !== null && typeof prototype === "object" &&
    isCallable((prototype as { readonly arrayBuffer?: unknown }).arrayBuffer);
}

function hasRandomUuid(value: unknown): boolean {
  return value !== null && typeof value === "object" &&
    isCallable((value as { readonly randomUUID?: unknown }).randomUUID);
}

/** The browser globals needed to inspect WebRTC support without creating resources. */
export interface BrowserCapabilityEnvironment {
  readonly RTCPeerConnection?: unknown;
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

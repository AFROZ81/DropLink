import type { PeerConnectionFactoryResult } from "../model/webrtcContracts";
import { getNativePeerConnectionConstructor } from "../model/browserCapabilities";

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = Object.freeze([]);

export type NativePeerConnectionConstructor = new (configuration?: RTCConfiguration) => RTCPeerConnection;

export interface PeerConnectionFactoryOptions {
  /** Test seam; production uses the browser's native constructor. */
  nativeConstructor?: NativePeerConnectionConstructor | null;
  /** Extension point for a separately approved configuration; defaults to host-only ICE. */
  iceServers?: readonly RTCIceServer[];
}

/** Creates a native peer connection without exposing constructor errors or enabling media access. */
export function createPeerConnection(options: PeerConnectionFactoryOptions = {}): PeerConnectionFactoryResult {
  const NativeConstructor = options.nativeConstructor === undefined
    ? getBrowserConstructor()
    : options.nativeConstructor;
  if (!NativeConstructor) return { created: false, failure: "unsupported" };

  try {
    const configuration: RTCConfiguration = { iceServers: [...(options.iceServers ?? DEFAULT_ICE_SERVERS)] };
    return { created: true, connection: new NativeConstructor(configuration) };
  } catch {
    return { created: false, failure: "construction_failed" };
  }
}

function getBrowserConstructor(): NativePeerConnectionConstructor | null {
  return getNativePeerConnectionConstructor();
}

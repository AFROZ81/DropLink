import { encodeTransferControl, parseTransferControl } from "./transferControlMessages";
import type { TransferControlMessage } from "./transferControlMessages";
import { TRANSFER_MAX_CONTROL_BYTES, TRANSFER_MAX_FRAME_BYTES } from "./transferProtocolConstants";
import { decodeBinaryChunkFrame } from "./binaryFrameCodec";

export type ProtocolFailure = "invalid_control" | "control_too_large" | "invalid_frame" | "identity_mismatch" | "unsafe_offset" | "unsupported_representation";
export type DecodedTransferMessage = { kind: "control"; message: TransferControlMessage } | { kind: "binary"; frame: import("./binaryFrameCodec").BinaryChunkFrame };

export function validateOutgoingControl(message: TransferControlMessage, maximumMessageBytes: number): Uint8Array | null {
  if (!Number.isSafeInteger(maximumMessageBytes) || maximumMessageBytes <= 0) return null;
  const bytes = encodeTransferControl(message, Math.min(TRANSFER_MAX_CONTROL_BYTES, maximumMessageBytes));
  return bytes && bytes.byteLength <= maximumMessageBytes ? bytes : null;
}

export function validateIncomingText(bytes: Uint8Array, identity: { sessionId: string; transferId?: string }): ReturnType<typeof parseTransferControl> {
  return parseTransferControl(bytes, identity);
}

export type IncomingProtocolResult = { valid: true; message: DecodedTransferMessage } | { valid: false; failure: ProtocolFailure };
export function decodeDataChannelMessage(data: unknown, identity: { sessionId: string }, maximumMessageBytes: number): IncomingProtocolResult {
  if (!Number.isSafeInteger(maximumMessageBytes) || maximumMessageBytes <= 0) return { valid: false, failure: "invalid_frame" };
  if (typeof data === "string") {
    if (data.length > TRANSFER_MAX_CONTROL_BYTES) return { valid: false, failure: "control_too_large" };
    const bytes = new TextEncoder().encode(data);
    if (bytes.byteLength > Math.min(TRANSFER_MAX_CONTROL_BYTES, maximumMessageBytes)) return { valid: false, failure: "control_too_large" };
    const parsed = parseTransferControl(bytes, identity);
    return parsed.valid ? { valid: true, message: { kind: "control", message: parsed.message } } : { valid: false, failure: parsed.failure };
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > Math.min(TRANSFER_MAX_FRAME_BYTES, maximumMessageBytes)) return { valid: false, failure: "invalid_frame" };
    const decoded = decodeBinaryChunkFrame(data, identity);
    return decoded.valid ? { valid: true, message: { kind: "binary", frame: decoded.frame } } : { valid: false, failure: decoded.failure };
  }
  return { valid: false, failure: "unsupported_representation" };
}

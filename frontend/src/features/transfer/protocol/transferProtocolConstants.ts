export const TRANSFER_PROTOCOL_VERSION = 1 as const;
export const TRANSFER_BINARY_MAGIC = "DLNK" as const;
export const TRANSFER_BINARY_CHUNK_TYPE = 1 as const;
export const TRANSFER_BINARY_HEADER_BYTES = 56;
export const TRANSFER_MAX_CHUNK_PAYLOAD_BYTES = 16_384;
export const TRANSFER_MAX_FRAME_BYTES = TRANSFER_BINARY_HEADER_BYTES + TRANSFER_MAX_CHUNK_PAYLOAD_BYTES;
export const TRANSFER_MAX_CHUNK_COUNT = 8_192;
export const TRANSFER_MAX_CONTROL_BYTES = 4_096;
export const TRANSFER_SEND_HIGH_WATER_BYTES = 1_048_576;
export const TRANSFER_SEND_LOW_WATER_BYTES = 262_144;
export const TRANSFER_FAILURE_CODES = ["invalid_metadata", "invalid_frame", "invalid_sequence", "size_limit", "assembly_failed", "channel_closed", "operation_failed", "unsupported_message_size"] as const;
export type TransferFailureCode = typeof TRANSFER_FAILURE_CODES[number];
export type NegotiatedMessageLimit = { kind: "finite"; bytes: number } | { kind: "unlimited" } | { kind: "unavailable" } | { kind: "invalid" };
export type TransferSizingResult =
  | { supported: true; negotiatedLimit: "finite" | "unlimited"; maximumFrameBytes: number; maximumPayloadBytes: number; requiredChunkCount: number }
  | { supported: false; failure: "message_size_unavailable" | "message_size_invalid" | "control_does_not_fit" | "payload_does_not_fit" | "chunk_count_exceeded" };

export function readNegotiatedMessageLimit(value: number | null | undefined): NegotiatedMessageLimit {
  if (value === null || value === undefined) return { kind: "unavailable" };
  if (value === Number.POSITIVE_INFINITY) return { kind: "unlimited" };
  if (!Number.isFinite(value) || value <= 0) return { kind: "invalid" };
  const wholeBytes = Math.floor(value);
  return wholeBytes > 0 ? { kind: "finite", bytes: wholeBytes } : { kind: "invalid" };
}

export function planTransferSizing(limit: NegotiatedMessageLimit, byteLength: number, largestControlBytes = 0): TransferSizingResult {
  if (limit.kind === "unavailable") return { supported: false, failure: "message_size_unavailable" };
  if (limit.kind === "invalid") return { supported: false, failure: "message_size_invalid" };
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || !Number.isSafeInteger(largestControlBytes) || largestControlBytes < 0) return { supported: false, failure: "message_size_invalid" };
  const maximumFrameBytes = limit.kind === "unlimited" ? TRANSFER_MAX_FRAME_BYTES : Math.min(TRANSFER_MAX_FRAME_BYTES, limit.bytes);
  if (largestControlBytes > maximumFrameBytes) return { supported: false, failure: "control_does_not_fit" };
  const maximumPayloadBytes = Math.max(0, Math.min(TRANSFER_MAX_CHUNK_PAYLOAD_BYTES, maximumFrameBytes - TRANSFER_BINARY_HEADER_BYTES));
  if (byteLength === 0) return { supported: true, negotiatedLimit: limit.kind, maximumFrameBytes, maximumPayloadBytes, requiredChunkCount: 0 };
  if (maximumPayloadBytes <= 0) return { supported: false, failure: "payload_does_not_fit" };
  const requiredChunkCount = Math.ceil(byteLength / maximumPayloadBytes);
  if (!Number.isSafeInteger(requiredChunkCount) || requiredChunkCount > TRANSFER_MAX_CHUNK_COUNT) return { supported: false, failure: "chunk_count_exceeded" };
  return { supported: true, negotiatedLimit: limit.kind, maximumFrameBytes, maximumPayloadBytes, requiredChunkCount };
}

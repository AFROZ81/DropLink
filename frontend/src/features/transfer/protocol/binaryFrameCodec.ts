import { isCanonicalUuid } from "./transferControlMessages";
import { TRANSFER_BINARY_CHUNK_TYPE, TRANSFER_BINARY_HEADER_BYTES, TRANSFER_BINARY_MAGIC, TRANSFER_MAX_CHUNK_PAYLOAD_BYTES, TRANSFER_PROTOCOL_VERSION } from "./transferProtocolConstants";

export interface BinaryChunkFrame {
  readonly sessionId: string;
  readonly transferId: string;
  readonly sequence: number;
  readonly offset: bigint;
  /** Decode returns a view into the incoming ArrayBuffer. Encode copies payload into a new frame. */
  readonly payload: Uint8Array;
}
export type BinaryFrameResult = { valid: true; frame: BinaryChunkFrame } | { valid: false; failure: "invalid_frame" | "identity_mismatch" | "unsafe_offset" };

let magic: Uint8Array | null | undefined;
const maxOffset = BigInt(Number.MAX_SAFE_INTEGER);

export function encodeBinaryChunkFrame(frame: BinaryChunkFrame): Uint8Array | null {
  if (!isCanonicalUuid(frame.sessionId) || !isCanonicalUuid(frame.transferId) || !Number.isInteger(frame.sequence) || frame.sequence < 0 || frame.sequence > 0xffff_ffff ||
      typeof frame.offset !== "bigint" || frame.offset < 0n || frame.offset > maxOffset || !(frame.payload instanceof Uint8Array) || frame.payload.byteLength < 1 || frame.payload.byteLength > TRANSFER_MAX_CHUNK_PAYLOAD_BYTES) return null;
  const magicBytes = getMagicBytes();
  if (!magicBytes) return null;
  const bytes = new Uint8Array(TRANSFER_BINARY_HEADER_BYTES + frame.payload.byteLength);
  bytes.set(magicBytes, 0);
  const view = new DataView(bytes.buffer);
  view.setUint8(4, TRANSFER_PROTOCOL_VERSION);
  view.setUint8(5, TRANSFER_BINARY_CHUNK_TYPE);
  view.setUint16(6, 0, false);
  if (!writeUuid(bytes, 8, frame.sessionId) || !writeUuid(bytes, 24, frame.transferId)) return null;
  view.setUint32(40, frame.sequence, false);
  view.setBigUint64(44, frame.offset, false);
  view.setUint32(52, frame.payload.byteLength, false);
  bytes.set(frame.payload, TRANSFER_BINARY_HEADER_BYTES);
  return bytes;
}

export function decodeBinaryChunkFrame(bytes: ArrayBufferLike, expected?: { readonly sessionId: string; readonly transferId?: string }): BinaryFrameResult {
  if (bytes.byteLength < TRANSFER_BINARY_HEADER_BYTES || bytes.byteLength > TRANSFER_BINARY_HEADER_BYTES + TRANSFER_MAX_CHUNK_PAYLOAD_BYTES) return { valid: false, failure: "invalid_frame" };
  try {
    const magicBytes = getMagicBytes();
    if (!magicBytes) return { valid: false, failure: "invalid_frame" };
    const data = new Uint8Array(bytes);
    if (!magicBytes.every((value, index) => data[index] === value)) return { valid: false, failure: "invalid_frame" };
    const view = new DataView(bytes);
    if (view.getUint8(4) !== TRANSFER_PROTOCOL_VERSION || view.getUint8(5) !== TRANSFER_BINARY_CHUNK_TYPE || view.getUint16(6, false) !== 0) return { valid: false, failure: "invalid_frame" };
    const payloadLength = view.getUint32(52, false);
    if (payloadLength < 1 || payloadLength > TRANSFER_MAX_CHUNK_PAYLOAD_BYTES || payloadLength !== bytes.byteLength - TRANSFER_BINARY_HEADER_BYTES) return { valid: false, failure: "invalid_frame" };
    const offset = view.getBigUint64(44, false);
    if (offset > maxOffset) return { valid: false, failure: "unsafe_offset" };
    const frame: BinaryChunkFrame = {
      sessionId: readUuid(data, 8), transferId: readUuid(data, 24), sequence: view.getUint32(40, false), offset,
      payload: new Uint8Array(bytes, TRANSFER_BINARY_HEADER_BYTES, payloadLength),
    };
    if (!isCanonicalUuid(frame.sessionId) || !isCanonicalUuid(frame.transferId)) return { valid: false, failure: "invalid_frame" };
    if (expected && (frame.sessionId.toLowerCase() !== expected.sessionId.toLowerCase() || (expected.transferId !== undefined && frame.transferId.toLowerCase() !== expected.transferId.toLowerCase()))) return { valid: false, failure: "identity_mismatch" };
    return { valid: true, frame };
  } catch { return { valid: false, failure: "invalid_frame" }; }
}

function getMagicBytes(): Uint8Array | null {
  if (magic !== undefined) return magic;
  try {
    const Encoder = globalThis.TextEncoder;
    magic = typeof Encoder === "function" ? new Encoder().encode(TRANSFER_BINARY_MAGIC) : null;
  } catch {
    magic = null;
  }
  return magic;
}

function writeUuid(target: Uint8Array, offset: number, value: string): boolean {
  if (!isCanonicalUuid(value)) return false;
  const hex = value.replaceAll("-", "");
  for (let i = 0; i < 16; i++) target[offset + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return true;
}
function readUuid(bytes: Uint8Array, offset: number): string {
  const hex = Array.from(bytes.subarray(offset, offset + 16), (part) => part.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

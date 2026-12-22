import { describe, expect, it, vi } from "vitest";
import { decodeBinaryChunkFrame, encodeBinaryChunkFrame } from "./binaryFrameCodec";
import { TRANSFER_BINARY_HEADER_BYTES, TRANSFER_MAX_CHUNK_PAYLOAD_BYTES } from "./transferProtocolConstants";

const sessionId = "00112233-4455-4677-8899-aabbccddeeff";
const transferId = "ffeeddcc-bbaa-4988-8776-554433221100";

describe("binary transfer frame codec", () => {
  it("loads without TextEncoder and rejects direct operations when it is unavailable", async () => {
    const nativeTextEncoder = globalThis.TextEncoder;
    vi.stubGlobal("TextEncoder", undefined);
    vi.resetModules();
    try {
      const codec = await import("./binaryFrameCodec");
      expect(codec.encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) })).toBeNull();
      expect(codec.decodeBinaryChunkFrame(new ArrayBuffer(56))).toEqual({ valid: false, failure: "invalid_frame" });
    } finally {
      vi.stubGlobal("TextEncoder", nativeTextEncoder);
      vi.resetModules();
    }
  });

  it("encodes the exact header in network order and canonical UUID byte order", () => {
    const encoded = encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0x01020304, offset: 0x0001020304050607n, payload: new Uint8Array([0xaa, 0xbb]) });
    expect(encoded).not.toBeNull();
    const bytes = encoded!;
    expect(Array.from(bytes.subarray(0, 8))).toEqual([0x44, 0x4c, 0x4e, 0x4b, 1, 1, 0, 0]);
    expect(Array.from(bytes.subarray(8, 24))).toEqual([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x46, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(40, false)).toBe(0x01020304);
    expect(view.getBigUint64(44, false)).toBe(0x0001020304050607n);
    expect(view.getUint32(52, false)).toBe(2);
    expect(Array.from(bytes.subarray(56))).toEqual([0xaa, 0xbb]);
  });

  it("round trips, enforces identities and returns a payload view into the received buffer", () => {
    const encoded = encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([3, 4]) })!;
    const decoded = decodeBinaryChunkFrame(encoded.buffer, { sessionId, transferId });
    expect(decoded.valid).toBe(true);
    if (decoded.valid) {
      expect(decoded.frame).toMatchObject({ sessionId, transferId, sequence: 0, offset: 0n });
      expect(decoded.frame.payload.buffer).toBe(encoded.buffer);
    }
    expect(decodeBinaryChunkFrame(encoded.buffer, { sessionId: transferId }).valid).toBe(false);
  });

  it("rejects invalid sequence boundary values while supporting the uint32 wire boundaries", () => {
    for (const sequence of [-1, 1.5, 0x1_0000_0000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(encodeBinaryChunkFrame({ sessionId, transferId, sequence, offset: 0n, payload: new Uint8Array([1]) }), String(sequence)).toBeNull();
    }

    for (const sequence of [0, 0xffff_ffff]) {
      const encoded = encodeBinaryChunkFrame({ sessionId, transferId, sequence, offset: 0n, payload: new Uint8Array([1]) });
      expect(encoded).not.toBeNull();
      if (encoded) {
        const decoded = decodeBinaryChunkFrame(encoded.buffer);
        expect(decoded.valid).toBe(true);
        if (decoded.valid) expect(decoded.frame.sequence).toBe(sequence);
      }
    }
    // Transfer-level chunk-count limits are enforced by sizing and receiver logic,
    // independently of the frame's uint32 sequence representation.
  });

  it("rejects malformed header fields, lengths, identifiers, unsafe offsets and payload limits", () => {
    const base = encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) })!;
    for (const [index, value] of [[0, 0], [4, 2], [5, 2], [7, 1]] as number[][]) {
      const bytes = base.slice(); bytes[index] = value; expect(decodeBinaryChunkFrame(bytes.buffer).valid).toBe(false);
    }
    const wrongLength = base.slice(); new DataView(wrongLength.buffer).setUint32(52, 2, false); expect(decodeBinaryChunkFrame(wrongLength.buffer).valid).toBe(false);
    expect(decodeBinaryChunkFrame(base.slice(0, 55).buffer).valid).toBe(false);
    const unsafe = base.slice(); new DataView(unsafe.buffer).setBigUint64(44, BigInt(Number.MAX_SAFE_INTEGER) + 1n, false);
    expect(decodeBinaryChunkFrame(unsafe.buffer)).toEqual({ valid: false, failure: "unsafe_offset" });
    expect(encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: BigInt(Number.MAX_SAFE_INTEGER) + 1n, payload: new Uint8Array([1]) })).toBeNull();
    expect(encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array(TRANSFER_MAX_CHUNK_PAYLOAD_BYTES + 1) })).toBeNull();
    expect(TRANSFER_BINARY_HEADER_BYTES + TRANSFER_MAX_CHUNK_PAYLOAD_BYTES).toBe(16_440);
  });
});

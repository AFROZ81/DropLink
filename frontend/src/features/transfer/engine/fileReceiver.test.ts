import { describe, expect, it } from "vitest";
import { FileReceiver } from "./fileReceiver";
import type { TransferControlMessage } from "../protocol/transferControlMessages";
import { parseTransferControl } from "../protocol/transferControlMessages";
import type { BinaryChunkFrame } from "../protocol/binaryFrameCodec";

const sessionId = "11111111-1111-4111-8111-111111111111"; const transferId = "22222222-2222-4222-8222-222222222222";
function receiver(size: number, authorized = true) { return new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: size, fileName: "x.bin", isAuthorized: () => authorized }); }
const start = (size: number, chunkPayloadSize = 2): Extract<TransferControlMessage, { type: "start" }> => ({ v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: size, chunkPayloadSize });
const frame = (sequence: number, offset: number, values: number[]): BinaryChunkFrame => ({ sessionId, transferId, sequence, offset: BigInt(offset), payload: new Uint8Array(values) });
describe("FileReceiver", () => {
  it("reassembles exact sequential content and checks end counts", async () => {
    const target = receiver(5); expect(target.acceptControl(start(5)).ok).toBe(true);
    expect(target.acceptFrame(frame(0, 0, [1, 2])).ok).toBe(true); expect(target.acceptFrame(frame(1, 2, [3, 4])).ok).toBe(true);
    expect(target.acceptFrame(frame(2, 4, [5])).ok).toBe(true);
    const result = target.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 3, totalBytes: 5 });
    expect(result.ok).toBe(true); expect([...new Uint8Array(await result.file!.blob.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
  });
  it("supports zero bytes without binary frames", () => {
    const target = receiver(0); target.acceptControl(start(0));
    expect(target.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 0 }).file?.size).toBe(0);
  });
  it.each(["duplicate", "sequence", "offset", "length"] as const)("rejects invalid %s frame and clears retained content", (kind) => {
    const target = receiver(4); target.acceptControl(start(4)); target.acceptFrame(frame(0, 0, [1, 2]));
    const bad = kind === "duplicate" ? frame(0, 0, [1, 2]) : kind === "sequence" ? frame(3, 2, [3, 4]) : kind === "offset" ? frame(1, 1, [3, 4]) : frame(1, 2, [3]);
    expect(target.acceptFrame(bad).ok).toBe(false); expect(target.receivedBytes).toBe(0);
  });
  it("requires authorization before accepting controls or chunks", () => {
    const target = receiver(2, false); expect(target.acceptControl(start(2)).ok).toBe(false); expect(target.acceptFrame(frame(0, 0, [1, 2])).ok).toBe(false);
  });
  it("rejects a negotiated payload declaration that cannot fit and an excessive chunk plan", () => {
    const tooLargeForNegotiation = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: 1, fileName: "x.bin", maximumPayloadBytes: 1, isAuthorized: () => true });
    expect(tooLargeForNegotiation.acceptControl(start(1, 2)).ok).toBe(false);
    const excessive = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: 104_857_600, fileName: "x.bin", maximumPayloadBytes: 1, isAuthorized: () => true });
    expect(excessive.acceptControl(start(104_857_600, 1)).ok).toBe(false);
  });
  it("accepts the inclusive maximum file size and rejects one byte over without allocating content", () => {
    const maximumBytes = 104_857_600;
    const maximumReceiver = receiver(maximumBytes);
    const maximumControl = start(maximumBytes, 16_384);
    const maximumWire = new TextEncoder().encode(JSON.stringify(maximumControl));
    expect(parseTransferControl(maximumWire, { sessionId, transferId })).toMatchObject({ valid: true });
    expect(maximumReceiver.acceptControl(maximumControl)).toEqual({ ok: true });
    expect(maximumReceiver.receivedBytes).toBe(0);
    expect(maximumReceiver.chunkCount).toBe(0);
    expect(maximumReceiver.isComplete).toBe(false);

    const oversizedControl = { ...start(maximumBytes + 1, 16_384), expectedBytes: maximumBytes + 1 };
    const oversizedWire = new TextEncoder().encode(JSON.stringify(oversizedControl));
    expect(parseTransferControl(oversizedWire, { sessionId, transferId })).toMatchObject({ valid: false, failure: "invalid_control" });
    const oversizedReceiver = receiver(maximumBytes + 1);
    expect(oversizedReceiver.acceptControl(oversizedControl)).toMatchObject({ ok: false, failure: "invalid_metadata" });
    expect(oversizedReceiver.receivedBytes).toBe(0);
    expect(oversizedReceiver.chunkCount).toBe(0);
    expect(oversizedReceiver.isComplete).toBe(false);
  });
  it("fails closed and clears partial assembly when authorization is revoked mid-transfer", () => {
    let authorized = true;
    const target = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: 4, fileName: "x.bin", isAuthorized: () => authorized });
    expect(target.acceptControl(start(4)).ok).toBe(true);
    expect(target.acceptFrame(frame(0, 0, [1, 2])).ok).toBe(true);
    expect(target.receivedBytes).toBe(2);
    expect(target.chunkCount).toBe(1);

    authorized = false;
    expect(target.acceptFrame(frame(1, 2, [3, 4]))).toMatchObject({ ok: false, failure: "unauthorized" });
    expect(target.receivedBytes).toBe(0);
    expect(target.chunkCount).toBe(0);
    expect(target.isComplete).toBe(false);
    expect(target.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 4 })).toMatchObject({ ok: false });
    expect(target.acceptFrame(frame(0, 0, [1, 2])).ok).toBe(false);
    expect(target.isComplete).toBe(false);
  });
  it("rejects end before exact bytes and never returns a partial Blob", () => {
    const target = receiver(2); target.acceptControl(start(2));
    expect(target.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 2 })).toMatchObject({ ok: false });
  });
  it("rejects a wrong transfer identity and malformed start declaration", () => {
    const target = receiver(2);
    expect(target.acceptControl(start(3)).ok).toBe(false);
    const another = receiver(2); another.acceptControl(start(2));
    expect(another.acceptFrame({ ...frame(0, 0, [1, 2]), transferId: "55555555-5555-4555-8555-555555555555" }).ok).toBe(false);
  });
  it("strictly reassembles UTF-8 text, preserves BOM and rejects malformed UTF-8 and bad URL content", () => {
    const validText = "\uFEFFhi"; const bytes = new TextEncoder().encode(validText);
    const target = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: bytes.length, fileName: "", kind: "text", utf16CodeUnits: validText.length, isAuthorized: () => true });
    target.acceptControl({ ...start(bytes.length, bytes.length), kind: "text" }); target.acceptFrame(frame(0, 0, [...bytes]));
    const result = target.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 1, totalBytes: bytes.length });
    expect(result.file?.text).toBe(validText);

    const malformed = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: 2, fileName: "", kind: "text", utf16CodeUnits: 1, isAuthorized: () => true });
    malformed.acceptControl({ ...start(2), kind: "text" }); malformed.acceptFrame(frame(0, 0, [0xc3, 0x28]));
    expect(malformed.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 1, totalBytes: 2 })).toMatchObject({ ok: false });

    const badLink = "javascript:alert(1)"; const linkBytes = new TextEncoder().encode(badLink);
    const link = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: linkBytes.length, fileName: "", kind: "link", utf16CodeUnits: badLink.length, isAuthorized: () => true });
    link.acceptControl({ ...start(linkBytes.length), kind: "link" }); link.acceptFrame(frame(0, 0, [...linkBytes]));
    expect(link.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 1, totalBytes: linkBytes.length })).toMatchObject({ ok: false });
  });
  it("accepts zero-byte text and rejects a declared UTF-16 length mismatch", () => {
    const empty = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: 0, fileName: "", kind: "text", utf16CodeUnits: 0, isAuthorized: () => true });
    empty.acceptControl({ ...start(0), kind: "text" });
    expect(empty.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 0 }).file?.text).toBe("");
    const value = "é"; const bytes = new TextEncoder().encode(value);
    const mismatch = new FileReceiver({ sessionId, transferId, generation: 1, expectedBytes: bytes.length, fileName: "", kind: "text", utf16CodeUnits: 2, isAuthorized: () => true });
    mismatch.acceptControl({ ...start(bytes.length), kind: "text" }); mismatch.acceptFrame(frame(0, 0, [...bytes]));
    expect(mismatch.acceptControl({ v: 1, type: "end", sessionId, transferId, chunkCount: 1, totalBytes: bytes.length })).toMatchObject({ ok: false });
  });
});

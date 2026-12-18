import { describe, expect, it } from "vitest";
import { encodeTransferControl, parseTransferControl, validateControlDirection } from "./transferControlMessages";
import { TRANSFER_MAX_CONTROL_BYTES } from "./transferProtocolConstants";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";
const start = { v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: 0, chunkPayloadSize: 16_384 } as const;
function parse(value: string) { return parseTransferControl(new TextEncoder().encode(value)); }

describe("version 1 control messages", () => {
  it("round trips all documented message schemas and validates peer direction", () => {
    const messages = [start,
      { v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 0 },
      { v: 1, type: "completion-ack", sessionId, transferId, chunkCount: 0, totalBytes: 0 },
      { v: 1, type: "receiver-ready", sessionId, transferId },
      { v: 1, type: "cancel", sessionId, transferId, reason: "user" },
      { v: 1, type: "failure", sessionId, transferId, code: "channel_closed" },
    ] as const;
    for (const message of messages) {
      const bytes = encodeTransferControl(message);
      expect(bytes).not.toBeNull();
      expect(parseTransferControl(bytes!).valid).toBe(true);
    }
    const parsedStart = parseTransferControl(encodeTransferControl(start)!);
    if (parsedStart.valid) expect(validateControlDirection(parsedStart.message, "sender")).toBe(true);
    expect(validateControlDirection({ ...start, type: "end", chunkCount: 0, totalBytes: 0 }, "receiver")).toBe(false);
    const ready = { v: 1, type: "receiver-ready", sessionId, transferId } as const;
    expect(validateControlDirection(ready, "receiver")).toBe(true);
    expect(validateControlDirection(ready, "sender")).toBe(false);
  });

  it("rejects unknown and prohibited fields, invalid values, identity mismatches and unsafe numbers", () => {
    expect(parse(JSON.stringify({ ...start, credential: "secret" })).valid).toBe(false);
    expect(parse(JSON.stringify({ ...start, rawText: "private" })).valid).toBe(false);
    expect(parse(`{"v":1,"type":"cancel","sessionId":"${sessionId}","transferId":"${transferId}","reason":"user","reason":"user"}`).valid).toBe(false);
    expect(parse(JSON.stringify({ ...start, type: "unknown" })).valid).toBe(false);
    expect(parse(JSON.stringify({ v: 1, type: "receiver-ready", sessionId, transferId, extra: true })).valid).toBe(false);
    expect(parse(JSON.stringify({ ...start, code: "made_up" })).valid).toBe(false);
    expect(parse(JSON.stringify({ ...start, expectedBytes: Number.MAX_SAFE_INTEGER + 1 })).valid).toBe(false);
    expect(parseTransferControl(encodeTransferControl(start)!, { sessionId: transferId }).valid).toBe(false);
    expect(parse(JSON.stringify({ ...start, transferId: "00000000-0000-0000-0000-000000000000" })).valid).toBe(false);
  });

  it("enforces UTF-8 byte limits and rejects malformed UTF-8 and escaped unpaired surrogates", () => {
    const tooLarge = new Uint8Array(TRANSFER_MAX_CONTROL_BYTES + 1);
    expect(parseTransferControl(tooLarge)).toEqual({ valid: false, failure: "control_too_large" });
    expect(parseTransferControl(new Uint8Array([0xc3, 0x28])).valid).toBe(false);
    expect(parse('{"v":1,"type":"cancel","sessionId":"11111111-1111-4111-8111-111111111111","transferId":"22222222-2222-4222-8222-222222222222","reason":"\\ud800"}').valid).toBe(false);
    const oversized = { ...start, expectedBytes: 104_857_600 };
    expect(encodeTransferControl(oversized, 20)).toBeNull();
  });
});

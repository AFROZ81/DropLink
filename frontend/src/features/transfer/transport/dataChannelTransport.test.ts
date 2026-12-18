import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeBinaryChunkFrame } from "../protocol/binaryFrameCodec";
import { DataChannelTransport } from "./dataChannelTransport";
import type { DataChannelTransportFailure } from "./dataChannelTransport";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";

class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = "blob";
  maxMessageSize: number | null = 65_536;
  sent: (string | ArrayBuffer)[] = [];
  shouldThrow = false;
  send = vi.fn((data: string | ArrayBuffer) => { if (this.shouldThrow) throw new Error("native failure"); this.sent.push(data); });
  closeChannel() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  emitMessage(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
  emitLow() { this.dispatchEvent(new Event("bufferedamountlow")); }
  asNative(): RTCDataChannel { return this as unknown as RTCDataChannel; }
}
function create(channel = new FakeChannel(), options: { isCurrent?: () => boolean; failure?: (failure: DataChannelTransportFailure) => void; deadline?: number; authorize?: (transferId: string) => boolean; authorizeMessage?: (transferId: string, message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary") => boolean } = {}) {
  const transport = new DataChannelTransport({ channel: channel.asNative(), sessionId, isCurrentGeneration: options.isCurrent ?? (() => true), getNegotiatedMaxMessageSize: () => channel.maxMessageSize, sendWaitDeadlineMs: options.deadline, onFailure: options.failure, authorizeTransfer: options.authorize ?? (() => true), authorizeMessage: options.authorizeMessage });
  return { channel, transport };
}
afterEach(() => vi.useRealTimers());

describe("generation-scoped DataChannel transport", () => {
  it("denies sends when no authoritative transfer capability is supplied", async () => {
    const channel = new FakeChannel();
    const transport = new DataChannelTransport({ channel: channel.asNative(), sessionId, isCurrentGeneration: () => true,
      getNegotiatedMaxMessageSize: () => channel.maxMessageSize });
    expect(await transport.sendControl({ v: 1, type: "cancel", sessionId, transferId, reason: "user" }))
      .toEqual({ sent: false, failure: "unauthorized" });
    expect(channel.send).not.toHaveBeenCalled();
    transport.dispose();
  });

  it("enforces the live message-specific capability at the native send boundary", async () => {
    let verifying = false;
    const { channel, transport } = create(new FakeChannel(), { authorizeMessage: (_id, message) => {
      if (verifying) return message === "control:completion-ack";
      return message === "binary" || message === "control:start" || message === "control:end";
    } });
    const frame = { sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) };
    expect((await transport.sendBinary(frame)).sent).toBe(true);
    verifying = true;
    expect(await transport.sendBinary({ ...frame, sequence: 1, offset: 1n })).toEqual({ sent: false, failure: "unauthorized" });
    expect(channel.sent).toHaveLength(1);
    expect(await transport.sendControl({ v: 1, type: "completion-ack", sessionId, transferId, chunkCount: 1, totalBytes: 1 })).toEqual({ sent: true });
    transport.dispose();
  });

  it("sets binaryType before message handling and exposes bounded negotiated sizing", () => {
    const { channel, transport } = create();
    expect(channel.binaryType).toBe("arraybuffer");
    expect(channel.bufferedAmountLowThreshold).toBe(262_144);
    expect(transport.negotiatedLimit).toEqual({ kind: "finite", bytes: 65_536 });
    expect(transport.plan(16_384, 100)).toMatchObject({ supported: true, maximumPayloadBytes: 16_384 });
    channel.maxMessageSize = Number.POSITIVE_INFINITY;
    expect(transport.negotiatedLimit).toEqual({ kind: "unlimited" });
    channel.maxMessageSize = null;
    expect(transport.plan(1, 100)).toEqual({ supported: false, failure: "message_size_unavailable" });
    channel.maxMessageSize = Number.NaN;
    expect(transport.plan(1, 100)).toEqual({ supported: false, failure: "message_size_invalid" });
    transport.dispose();
  });

  it("sends only session-bound validated controls and complete binary frames within the negotiated limit", async () => {
    const { channel, transport } = create();
    const control = { v: 1, type: "cancel", sessionId, transferId, reason: "user" } as const;
    expect(await transport.sendControl({ ...control, sessionId: transferId })).toEqual({ sent: false, failure: "identity_mismatch" });
    expect(await transport.sendControl(control)).toEqual({ sent: true });
    expect(typeof channel.sent[0]).toBe("string");
    const frame = { sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([4]) };
    expect(await transport.sendBinary(frame)).toEqual({ sent: true });
    expect(channel.sent[1]).toBeInstanceOf(ArrayBuffer);
    channel.maxMessageSize = 56;
    expect(await transport.sendBinary(frame)).toEqual({ sent: false, failure: "frame_too_large" });
    transport.dispose();
  });

  it("delivers only validated supported representations and never replays messages received without a subscriber", () => {
    const failures: DataChannelTransportFailure[] = [];
    const { channel, transport } = create(new FakeChannel(), { failure: (failure) => failures.push(failure) });
    const control = JSON.stringify({ v: 1, type: "cancel", sessionId, transferId, reason: "user" });
    channel.emitMessage(control);
    const received: string[] = [];
    transport.subscribe((message) => received.push(message.kind));
    expect(received).toEqual([]);
    expect(failures).toEqual(["unhandled_message"]);
    channel.emitMessage(control);
    channel.emitMessage(encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) })!.buffer);
    channel.emitMessage(new Blob(["not accepted as implicit text"]));
    channel.emitMessage({ data: control });
    expect(received).toEqual(["control", "binary"]);
    expect(failures).toEqual(["unhandled_message", "unsupported_representation", "unsupported_representation"]);
    transport.dispose();
  });

  it("rejects overlapping sends, handles low-water events and closes the missed-event race", async () => {
    const { channel, transport } = create();
    channel.bufferedAmount = 1_048_576;
    const frame = { sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) };
    const pending = transport.sendBinary(frame);
    expect(await transport.sendBinary(frame)).toEqual({ sent: false, failure: "overlapping_send" });
    channel.bufferedAmount = 0;
    channel.emitLow();
    expect(await pending).toEqual({ sent: true });
    expect(channel.send).toHaveBeenCalledTimes(1);
    transport.dispose();
  });

  it("revalidates transfer authorization after backpressure before the native send", async () => {
    let authorized = true;
    const { channel, transport } = create(new FakeChannel(), { authorize: (id) => authorized && id === transferId });
    const frame = { sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) };
    expect(await transport.sendBinary({ ...frame, transferId: "55555555-5555-4555-8555-555555555555" })).toEqual({ sent: false, failure: "unauthorized" });
    channel.bufferedAmount = 1_048_576;
    const pending = transport.sendBinary(frame);
    authorized = false;
    channel.bufferedAmount = 0;
    channel.emitLow();
    expect(await pending).toEqual({ sent: false, failure: "unauthorized" });
    expect(channel.send).not.toHaveBeenCalled();
    transport.dispose();
  });

  it("supports abort, bounded deadline, channel closure and disposal without sending later", async () => {
    vi.useFakeTimers();
    const frame = { sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) };
    const first = create();
    first.channel.bufferedAmount = 1_048_576;
    const abort = new AbortController();
    const aborted = first.transport.sendBinary(frame, abort.signal);
    abort.abort();
    expect(await aborted).toEqual({ sent: false, failure: "cancelled" });
    expect(first.channel.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    first.transport.dispose();

    const second = create(new FakeChannel(), { deadline: 500 });
    second.channel.bufferedAmount = 1_048_576;
    const deadline = second.transport.sendBinary(frame);
    await vi.advanceTimersByTimeAsync(500);
    expect(await deadline).toEqual({ sent: false, failure: "deadline_exceeded" });
    expect(second.channel.send).not.toHaveBeenCalled();
    second.transport.dispose();

    const third = create();
    third.channel.bufferedAmount = 1_048_576;
    const disposedWait = third.transport.sendBinary(frame);
    third.transport.dispose();
    expect(await disposedWait).toEqual({ sent: false, failure: "cancelled" });
    expect(third.channel.send).not.toHaveBeenCalled();

    const fourth = create();
    fourth.channel.bufferedAmount = 1_048_576;
    const closedWait = fourth.transport.sendBinary(frame);
    fourth.channel.closeChannel();
    expect(await closedWait).toEqual({ sent: false, failure: "channel_closed" });
    expect(fourth.channel.send).not.toHaveBeenCalled();
    fourth.transport.dispose();

    const fifth = create();
    fifth.channel.bufferedAmount = 1_048_576;
    const errorWait = fifth.transport.sendBinary(frame);
    fifth.channel.dispatchEvent(new Event("error"));
    expect(await errorWait).toEqual({ sent: false, failure: "channel_error" });
    expect(fifth.channel.send).not.toHaveBeenCalled();
    fifth.transport.dispose();
  });

  it("fails safely on native send errors, stale generations and channel closure and removes listeners", async () => {
    const failures: DataChannelTransportFailure[] = [];
    const channel = new FakeChannel();
    const remove = vi.spyOn(channel, "removeEventListener");
    const { transport } = create(channel, { failure: (failure) => failures.push(failure) });
    channel.shouldThrow = true;
    expect(await transport.sendBinary({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) })).toEqual({ sent: false, failure: "native_send_failed" });
    transport.dispose();
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
    expect(failures).toEqual([]);
    const stale = create(new FakeChannel(), { isCurrent: () => false });
    expect(await stale.transport.sendControl({ v: 1, type: "cancel", sessionId, transferId, reason: "user" })).toEqual({ sent: false, failure: "cancelled" });
    stale.transport.dispose();
  });
});

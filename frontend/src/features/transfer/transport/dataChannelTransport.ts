import { encodeBinaryChunkFrame } from "../protocol/binaryFrameCodec";
import { parseTransferControl } from "../protocol/transferControlMessages";
import { decodeDataChannelMessage } from "../protocol/protocolValidation";
import type { TransferControlMessage } from "../protocol/transferControlMessages";
import { planTransferSizing, readNegotiatedMessageLimit, TRANSFER_MAX_CONTROL_BYTES, TRANSFER_MAX_FRAME_BYTES, TRANSFER_SEND_HIGH_WATER_BYTES, TRANSFER_SEND_LOW_WATER_BYTES } from "../protocol/transferProtocolConstants";
import type { NegotiatedMessageLimit, TransferSizingResult } from "../protocol/transferProtocolConstants";
import type { BinaryChunkFrame } from "../protocol/binaryFrameCodec";

export type DataChannelTransportFailure = "invalid_control" | "control_too_large" | "invalid_frame" | "identity_mismatch" | "unsafe_offset" | "unsupported_representation" | "unhandled_message" | "channel_closed" | "channel_error" | "not_ready" | "overlapping_send" | "cancelled" | "deadline_exceeded" | "native_send_failed" | "message_size_unavailable" | "message_size_invalid" | "frame_too_large" | "unauthorized";
export type DataChannelTransportResult = { sent: true } | { sent: false; failure: DataChannelTransportFailure };
export type DataChannelTransportMessage = { kind: "control"; message: TransferControlMessage } | { kind: "binary"; frame: BinaryChunkFrame };

export interface DataChannelTransportOptions {
  readonly channel: RTCDataChannel;
  readonly sessionId: string;
  readonly isCurrentGeneration: () => boolean;
  readonly getNegotiatedMaxMessageSize: () => number | null | undefined;
  /** Provisional bounded wait; no transfer is enabled by constructing the transport. */
  readonly sendWaitDeadlineMs?: number;
  readonly onFailure?: (failure: DataChannelTransportFailure) => void;
  /** Current authoritative consent capability, rechecked at the native send boundary. */
  readonly authorizeTransfer?: (transferId: string) => boolean;
  readonly authorizeMessage?: (transferId: string, message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary") => boolean;
}

const DEFAULT_SEND_WAIT_DEADLINE_MS = 10_000;

/** Generation-scoped safe boundary around one controller-owned native DataChannel. */
export class DataChannelTransport {
  private readonly channel: RTCDataChannel;
  private readonly sessionId: string;
  private readonly current: () => boolean;
  private readonly getMessageLimit: () => number | null | undefined;
  private readonly waitDeadlineMs: number;
  private readonly onFailure?: (failure: DataChannelTransportFailure) => void;
  private readonly authorizeTransfer: (transferId: string) => boolean;
  private readonly authorizeMessage: (transferId: string, message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary") => boolean;
  private readonly abortController = new AbortController();
  private subscriber: ((message: DataChannelTransportMessage) => void) | null = null;
  private failureSubscriber: ((failure: DataChannelTransportFailure) => void) | null = null;
  private disposed = false;
  private sending = false;
  private readonly messageHandler: (event: MessageEvent<unknown>) => void;
  private readonly closeHandler: () => void;
  private readonly errorHandler: () => void;

  constructor(options: DataChannelTransportOptions) {
    if (!isGuid(options.sessionId) || !Number.isSafeInteger(options.sendWaitDeadlineMs ?? DEFAULT_SEND_WAIT_DEADLINE_MS) || (options.sendWaitDeadlineMs ?? DEFAULT_SEND_WAIT_DEADLINE_MS) <= 0)
      throw new Error("Invalid DataChannel transport configuration.");
    this.channel = options.channel;
    this.sessionId = options.sessionId;
    this.current = options.isCurrentGeneration;
    this.getMessageLimit = options.getNegotiatedMaxMessageSize;
    this.waitDeadlineMs = options.sendWaitDeadlineMs ?? DEFAULT_SEND_WAIT_DEADLINE_MS;
    this.onFailure = options.onFailure;
    this.authorizeTransfer = options.authorizeTransfer ?? (() => false);
    this.authorizeMessage = options.authorizeMessage ?? (() => true);
    this.channel.binaryType = "arraybuffer";
    this.channel.bufferedAmountLowThreshold = TRANSFER_SEND_LOW_WATER_BYTES;
    this.messageHandler = (event) => this.handleMessage(event.data);
    this.closeHandler = () => this.failPending("channel_closed");
    this.errorHandler = () => this.failPending("channel_error");
    this.channel.addEventListener("message", this.messageHandler);
    this.channel.addEventListener("close", this.closeHandler);
    this.channel.addEventListener("error", this.errorHandler);
  }

  get isReady(): boolean { return !this.disposed && this.current() && this.channel.readyState === "open"; }
  get bufferedAmount(): number { return this.channel.bufferedAmount; }
  get negotiatedLimit(): NegotiatedMessageLimit { return readNegotiatedMessageLimit(this.safeReadLimit()); }
  get maximumFrameBytes(): number | null {
    const limit = this.negotiatedLimit;
    return limit.kind === "finite" ? Math.min(TRANSFER_MAX_FRAME_BYTES, limit.bytes) : limit.kind === "unlimited" ? TRANSFER_MAX_FRAME_BYTES : null;
  }

  plan(byteLength: number, largestControlBytes: number): TransferSizingResult {
    return planTransferSizing(this.negotiatedLimit, byteLength, largestControlBytes);
  }

  subscribe(listener: (message: DataChannelTransportMessage) => void): () => void {
    if (this.disposed || !this.current() || this.subscriber) return () => undefined;
    this.subscriber = listener;
    return () => { if (this.subscriber === listener) this.subscriber = null; };
  }

  subscribeFailures(listener: (failure: DataChannelTransportFailure) => void): () => void {
    if (this.disposed || !this.current() || this.failureSubscriber) return () => undefined;
    this.failureSubscriber = listener;
    return () => { if (this.failureSubscriber === listener) this.failureSubscriber = null; };
  }

  sendControl(message: TransferControlMessage, signal?: AbortSignal): Promise<DataChannelTransportResult> {
    if (typeof message !== "object" || message === null || typeof message.sessionId !== "string") return Promise.resolve({ sent: false, failure: "invalid_control" });
    if (message.sessionId.toLowerCase() !== this.sessionId.toLowerCase()) return Promise.resolve({ sent: false, failure: "identity_mismatch" });
    if (!this.isAuthorized(message.transferId) || !this.isMessageAuthorized(message.transferId, `control:${message.type}`)) return Promise.resolve({ sent: false, failure: "unauthorized" });
    const limit = this.readUsableLimit();
    if (!limit) return Promise.resolve({ sent: false, failure: this.limitFailure() });
    let text: string;
    try { text = JSON.stringify(message); } catch { return Promise.resolve({ sent: false, failure: "invalid_control" }); }
    const bytes = new TextEncoder().encode(text);
    const parsed = parseTransferControl(bytes, { sessionId: this.sessionId });
    if (!parsed.valid) return Promise.resolve({ sent: false, failure: parsed.failure });
    if (bytes.byteLength > TRANSFER_MAX_CONTROL_BYTES) return Promise.resolve({ sent: false, failure: "control_too_large" });
    if (bytes.byteLength > limit) return Promise.resolve({ sent: false, failure: "frame_too_large" });
    return this.sendNative(text, message.transferId, `control:${message.type}`, signal);
  }

  sendBinary(frame: BinaryChunkFrame, signal?: AbortSignal): Promise<DataChannelTransportResult> {
    if (typeof frame !== "object" || frame === null || typeof frame.sessionId !== "string") return Promise.resolve({ sent: false, failure: "invalid_frame" });
    if (frame.sessionId.toLowerCase() !== this.sessionId.toLowerCase()) return Promise.resolve({ sent: false, failure: "identity_mismatch" });
    if (!this.isAuthorized(frame.transferId) || !this.isMessageAuthorized(frame.transferId, "binary")) return Promise.resolve({ sent: false, failure: "unauthorized" });
    const limit = this.readUsableLimit();
    if (!limit) return Promise.resolve({ sent: false, failure: this.limitFailure() });
    const encoded = encodeBinaryChunkFrame(frame);
    if (!encoded) return Promise.resolve({ sent: false, failure: "invalid_frame" });
    if (encoded.byteLength > limit || encoded.byteLength > TRANSFER_MAX_FRAME_BYTES) return Promise.resolve({ sent: false, failure: "frame_too_large" });
    return this.sendNative(toArrayBuffer(encoded), frame.transferId, "binary", signal);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriber = null;
    this.failureSubscriber = null;
    this.abortController.abort();
    this.removeListeners();
  }

  private async sendNative(data: string | ArrayBuffer, transferId: string, message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary", signal?: AbortSignal): Promise<DataChannelTransportResult> {
    if (this.sending) return { sent: false, failure: "overlapping_send" };
    this.sending = true;
    try {
      if (signal?.aborted || this.abortController.signal.aborted) return { sent: false, failure: "cancelled" };
      if (!this.isAuthorized(transferId) || !this.isMessageAuthorized(transferId, message)) return { sent: false, failure: "unauthorized" };
      if (!this.isReady) return { sent: false, failure: this.disposed || !this.current() ? "cancelled" : "not_ready" };
      const byteLength = typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
      const limit = this.readUsableLimit();
      if (limit === null) return { sent: false, failure: this.limitFailure() };
      if (byteLength > limit) return { sent: false, failure: "frame_too_large" };
      if (!Number.isSafeInteger(this.channel.bufferedAmount) || this.channel.bufferedAmount < 0) return { sent: false, failure: "channel_error" };
      const wait = await this.waitForCapacity(byteLength, signal);
      if (wait !== null) return { sent: false, failure: wait };
      if (signal?.aborted || this.abortController.signal.aborted || !this.current()) return { sent: false, failure: "cancelled" };
      if (!this.isAuthorized(transferId) || !this.isMessageAuthorized(transferId, message)) return { sent: false, failure: "unauthorized" };
      if (this.channel.readyState !== "open") return { sent: false, failure: "channel_closed" };
      try {
        if (!this.isAuthorized(transferId) || !this.isMessageAuthorized(transferId, message)) return { sent: false, failure: "unauthorized" };
        if (typeof data === "string") this.channel.send(data); else this.channel.send(data);
        return { sent: true };
      }
      catch { return { sent: false, failure: "native_send_failed" }; }
    } finally { this.sending = false; }
  }

  private waitForCapacity(nextBytes: number, signal?: AbortSignal): Promise<DataChannelTransportFailure | null> {
    if (this.channel.bufferedAmount + nextBytes <= TRANSFER_SEND_HIGH_WATER_BYTES) return Promise.resolve(null);
    if (signal?.aborted || this.abortController.signal.aborted) return Promise.resolve("cancelled");
    return new Promise((resolve) => {
      let settled = false;
      const deadlineAt = monotonicNow() + this.waitDeadlineMs;
      const timeout = setTimeout(() => finish("deadline_exceeded"), this.waitDeadlineMs);
      const externalAbort = () => finish("cancelled");
      const internalAbort = () => finish("cancelled");
      const check = () => {
        if (this.disposed || !this.current()) finish("cancelled");
        else if (this.channel.readyState !== "open") finish("channel_closed");
        else if (!Number.isSafeInteger(this.channel.bufferedAmount) || this.channel.bufferedAmount < 0) finish("channel_error");
        else if (monotonicNow() >= deadlineAt) finish("deadline_exceeded");
        else if (this.channel.bufferedAmount + nextBytes <= TRANSFER_SEND_HIGH_WATER_BYTES) finish(null);
      };
      const finish = (result: DataChannelTransportFailure | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.channel.removeEventListener("bufferedamountlow", check);
        this.channel.removeEventListener("close", check);
        this.channel.removeEventListener("error", error);
        signal?.removeEventListener("abort", externalAbort);
        this.abortController.signal.removeEventListener("abort", internalAbort);
        resolve(result);
      };
      const error = () => finish("channel_error");
      this.channel.addEventListener("bufferedamountlow", check);
      this.channel.addEventListener("close", check);
      this.channel.addEventListener("error", error);
      signal?.addEventListener("abort", externalAbort, { once: true });
      this.abortController.signal.addEventListener("abort", internalAbort, { once: true });
      check(); // Closes the low-water event registration race.
    });
  }

  private handleMessage(data: unknown): void {
    if (this.disposed || !this.current()) return;
    const negotiatedLimit = this.readUsableLimit();
    if (negotiatedLimit === null) { this.reportFailure(this.limitFailure()); return; }
    const decoded = decodeDataChannelMessage(data, { sessionId: this.sessionId }, negotiatedLimit);
    if (!decoded.valid) { this.reportFailure(decoded.failure); return; }
    const message = decoded.message;
    // No subscriber means unsolicited data is discarded immediately, never queued or replayed.
    const listener = this.subscriber;
    if (!listener) { this.reportFailure("unhandled_message"); return; }
    try { listener(message); } catch { this.reportFailure("invalid_frame"); }
  }

  private safeReadLimit(): number | null | undefined { try { return this.getMessageLimit(); } catch { return Number.NaN; } }
  private isAuthorized(transferId: string): boolean { try { return this.authorizeTransfer(transferId); } catch { return false; } }
  private isMessageAuthorized(transferId: string, message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary"): boolean { try { return this.authorizeMessage(transferId, message); } catch { return false; } }
  private readUsableLimit(): number | null {
    const limit = this.negotiatedLimit;
    if (limit.kind === "finite") return limit.bytes;
    if (limit.kind === "unlimited") return TRANSFER_MAX_FRAME_BYTES;
    return null;
  }
  private limitFailure(): "message_size_unavailable" | "message_size_invalid" { return this.negotiatedLimit.kind === "unavailable" ? "message_size_unavailable" : "message_size_invalid"; }
  private failPending(failure: DataChannelTransportFailure): void { if (this.sending) this.reportFailure(failure); }
  private reportFailure(failure: DataChannelTransportFailure): void {
    try { this.onFailure?.(failure); } catch { /* Observers cannot interrupt transport safety. */ }
    try { this.failureSubscriber?.(failure); } catch { /* Observers cannot interrupt transport safety. */ }
  }
  private removeListeners(): void {
    this.channel.removeEventListener("message", this.messageHandler);
    this.channel.removeEventListener("close", this.closeHandler);
    this.channel.removeEventListener("error", this.errorHandler);
  }
}

function isGuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) && value !== "00000000-0000-0000-0000-000000000000"; }
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer { const buffer = new ArrayBuffer(bytes.byteLength); new Uint8Array(buffer).set(bytes); return buffer; }
function monotonicNow(): number { return globalThis.performance?.now() ?? Date.now(); }

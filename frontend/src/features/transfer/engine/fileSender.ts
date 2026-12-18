import { encodeBinaryChunkFrame } from "../protocol/binaryFrameCodec";
import { encodeTransferControl, type TransferControlMessage } from "../protocol/transferControlMessages";
import { planTransferSizing, TRANSFER_MAX_CONTROL_BYTES, type NegotiatedMessageLimit } from "../protocol/transferProtocolConstants";
import type { DataChannelTransportResult } from "../transport/dataChannelTransport";

export interface FileSenderIdentity { readonly sessionId: string; readonly transferId: string; readonly participantId: string; readonly generation: number; }
export interface ReceiverReadinessGate { markStartSent(): void; wait(): Promise<boolean>; dispose(): void; }
export interface FileSenderOptions {
  readonly identity: FileSenderIdentity;
  readonly file: Blob;
  readonly fileName: string;
  readonly expectedBytes: number;
  readonly kind?: "file" | "text" | "link";
  readonly getLimit: () => NegotiatedMessageLimit;
  readonly isAccepted: () => boolean;
  readonly isAuthorized: () => boolean;
  readonly sendControl: (message: TransferControlMessage, signal: AbortSignal) => Promise<DataChannelTransportResult>;
  readonly sendFrame: (frame: { sessionId: string; transferId: string; sequence: number; offset: bigint; payload: Uint8Array }, signal: AbortSignal) => Promise<DataChannelTransportResult>;
  readonly start: (signal: AbortSignal) => Promise<boolean>;
  readonly prepareReceiverReadiness: (signal: AbortSignal) => ReceiverReadinessGate;
  readonly onLocalProgress?: (bytes: number) => void;
}

/** Sequential, bounded Blob slicing. It never reads ahead or automatically retries. */
export class FileSender {
  private readonly options: FileSenderOptions;
  private controller: AbortController | null = null;
  private disposed = false;
  constructor(options: FileSenderOptions) { this.options = options; }
  cancel(): void { this.controller?.abort(); }
  dispose(): void { this.disposed = true; this.cancel(); }
  async send(): Promise<{ sent: boolean; failure?: string; chunks: number; bytes: number }> {
    const o = this.options;
    if (this.disposed || this.controller || !o.isAccepted() || !o.isAuthorized() || o.file.size !== o.expectedBytes || o.expectedBytes > 104_857_600)
      return { sent: false, failure: "not_authorized", chunks: 0, bytes: 0 };
    const controller = new AbortController(); this.controller = controller;
    const id = o.identity;
    const start: TransferControlMessage = { v: 1, type: "start", sessionId: id.sessionId, transferId: id.transferId, kind: o.kind ?? "file", expectedBytes: o.expectedBytes, chunkPayloadSize: 1 };
    const end: TransferControlMessage = { v: 1, type: "end", sessionId: id.sessionId, transferId: id.transferId, chunkCount: 0, totalBytes: o.expectedBytes };
    const largest = Math.max(encodedSize(start), encodedSize(end));
    const sizing = planTransferSizing(o.getLimit(), o.expectedBytes, largest);
    if (!sizing.supported || (o.expectedBytes > 0 && sizing.maximumPayloadBytes < 1)) return this.finishFailure("size_limit");
    const payloadSize = o.expectedBytes === 0 ? Math.max(1, sizing.maximumPayloadBytes) : sizing.maximumPayloadBytes;
    const chunks = sizing.requiredChunkCount;
    const startMessage: TransferControlMessage = { ...start, chunkPayloadSize: payloadSize };
    const finalEnd: TransferControlMessage = { ...end, chunkCount: chunks };
    if (encodedSize(startMessage) > sizing.maximumFrameBytes || encodedSize(finalEnd) > sizing.maximumFrameBytes) return this.finishFailure("unsupported_message_size");
    try {
      if (!this.valid(controller)) return this.finishFailure("not_authorized");
      if (!(await o.start(controller.signal))) return this.finishFailure(controller.signal.aborted ? "cancelled" : "start_failed");
      if (!this.valid(controller)) return this.finishFailure("cancelled");
      const readiness = o.prepareReceiverReadiness(controller.signal);
      try {
        const readinessResult = readiness.wait();
        const startResult = await Promise.race([
          this.control(startMessage, controller.signal).then((sent) => ({ kind: "sent" as const, sent })),
          readinessResult.then((ready) => ({ kind: "readiness-ended" as const, ready })),
        ]);
        if (startResult.kind === "readiness-ended") {
          const cancelled = controller.signal.aborted;
          controller.abort();
          return this.finishFailure(cancelled ? "cancelled" : "deadline_exceeded");
        }
        if (!startResult.sent) return this.finishFailure("send_failed");
        readiness.markStartSent();
        if (!await readinessResult) return this.finishFailure(controller.signal.aborted ? "cancelled" : "deadline_exceeded");
      } finally { readiness.dispose(); }
      let offset = 0;
      for (let sequence = 0; sequence < chunks; sequence++) {
        if (!this.valid(controller)) return this.finishFailure("cancelled");
        const size = Math.min(payloadSize, o.expectedBytes - offset);
        const buffer = await o.file.slice(offset, offset + size).arrayBuffer();
        if (!this.valid(controller)) return this.finishFailure("cancelled");
        if (buffer.byteLength !== size) return this.finishFailure("file_read_failed");
        const payload = new Uint8Array(buffer);
        const frame = { sessionId: id.sessionId, transferId: id.transferId, sequence, offset: BigInt(offset), payload };
        const encoded = encodeBinaryChunkFrame(frame);
        if (!encoded || encoded.byteLength > sizing.maximumFrameBytes || !this.valid(controller)) return this.finishFailure("size_limit");
        const result = await o.sendFrame(frame, controller.signal);
        if (!result.sent || !this.valid(controller)) return this.finishFailure(result.sent ? "cancelled" : result.failure);
        offset += size;
        o.onLocalProgress?.(offset);
      }
      if (offset !== o.expectedBytes || !this.valid(controller)) return this.finishFailure("cancelled");
      if (!await this.control(finalEnd, controller.signal)) return this.finishFailure("send_failed");
      return { sent: true, chunks, bytes: offset };
    } catch { return this.finishFailure(controller.signal.aborted ? "cancelled" : "file_read_failed"); }
    finally { if (this.controller === controller) this.controller = null; }
  }
  private valid(controller: AbortController): boolean { return !this.disposed && !controller.signal.aborted && this.options.isAccepted() && this.options.isAuthorized(); }
  private async control(message: TransferControlMessage, signal: AbortSignal): Promise<boolean> {
    if (!this.valid(this.controller!)) return false;
    const bytes = encodeTransferControl(message);
    if (!bytes || bytes.byteLength > TRANSFER_MAX_CONTROL_BYTES) return false;
    const result = await this.options.sendControl(message, signal);
    return result.sent && this.valid(this.controller!);
  }
  private finishFailure(failure: string): { sent: false; failure: string; chunks: number; bytes: number } { return { sent: false, failure, chunks: 0, bytes: 0 }; }
}

function encodedSize(message: TransferControlMessage): number { return encodeTransferControl(message)?.byteLength ?? TRANSFER_MAX_CONTROL_BYTES + 1; }

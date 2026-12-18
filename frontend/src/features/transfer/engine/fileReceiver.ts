import type { TransferControlMessage } from "../protocol/transferControlMessages";
import type { BinaryChunkFrame } from "../protocol/binaryFrameCodec";
import { TRANSFER_MAX_CHUNK_COUNT } from "../protocol/transferProtocolConstants";
import { isValidHttpUrl, validateTextContent } from "../model/contentValidation";

export interface ReceivedFile { readonly blob: Blob; readonly fileName: string; readonly size: number; readonly chunkCount: number; readonly kind?: "file" | "text" | "link"; readonly text?: string; }
export interface FileReceiverOptions {
  readonly sessionId: string; readonly transferId: string; readonly generation: number; readonly expectedBytes: number;
  readonly fileName: string; readonly isAuthorized: () => boolean; readonly onProgress?: (bytes: number) => void;
  readonly kind?: "file" | "text" | "link"; readonly utf16CodeUnits?: number | null;
  readonly maximumPayloadBytes?: number;
}
/** Validates sequential frames and retains only validated payloads until complete assembly. */
export class FileReceiver {
  private readonly options: FileReceiverOptions;
  private started = false;
  private ended = false;
  private disposed = false;
  private payloads: Uint8Array[] = [];
  private received = 0;
  private payloadSize = 0;
  private complete: ReceivedFile | null = null;
  constructor(options: FileReceiverOptions) { this.options = options; }
  get receivedBytes(): number { return this.received; }
  get chunkCount(): number { return this.payloads.length; }
  get isComplete(): boolean { return this.complete !== null; }
  acceptControl(message: TransferControlMessage): { ok: boolean; failure?: string; file?: ReceivedFile } {
    if (this.disposed || !this.options.isAuthorized() || message.sessionId !== this.options.sessionId || message.transferId !== this.options.transferId)
      return this.fail("unauthorized");
    if (message.type === "start") {
      if (this.started || message.kind !== (this.options.kind ?? "file") || message.expectedBytes !== this.options.expectedBytes || message.expectedBytes > 104_857_600 || message.chunkPayloadSize < 1 || message.chunkPayloadSize > 16_384 ||
          (message.expectedBytes > 0 && this.options.maximumPayloadBytes !== undefined && message.chunkPayloadSize > this.options.maximumPayloadBytes) ||
          (message.expectedBytes > 0 && Math.ceil(message.expectedBytes / message.chunkPayloadSize) > TRANSFER_MAX_CHUNK_COUNT))
        return this.fail("invalid_metadata");
      this.started = true; this.payloadSize = message.chunkPayloadSize; return { ok: true };
    }
    if (message.type === "end") {
      if (!this.started || this.ended || message.totalBytes !== this.options.expectedBytes || message.chunkCount !== this.payloads.length || message.chunkCount > TRANSFER_MAX_CHUNK_COUNT || this.received !== this.options.expectedBytes)
        return this.fail("byte_count_mismatch");
      const expectedChunks = this.options.expectedBytes === 0 ? 0 : Math.ceil(this.options.expectedBytes / this.payloadSize);
      if (message.chunkCount !== expectedChunks) return this.fail("invalid_sequence");
      this.ended = true;
      try {
        const parts = this.payloads.map((part) => { const copy = new Uint8Array(part.byteLength); copy.set(part); return copy.buffer; });
        const blob = new Blob(parts, { type: "application/octet-stream" });
        if (blob.size !== this.options.expectedBytes) return this.fail("assembly_failed");
        const kind = this.options.kind ?? "file";
        let text: string | undefined;
        if (kind !== "file") {
          const bytes = new Uint8Array(blob.size); let offset = 0;
          for (const part of this.payloads) { bytes.set(part, offset); offset += part.byteLength; }
          try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return this.fail("invalid_metadata"); }
          const validated = validateTextContent(text);
          if (!validated.valid || validated.content.utf8.byteLength !== blob.size ||
              (this.options.utf16CodeUnits !== undefined && this.options.utf16CodeUnits !== null && text.length !== this.options.utf16CodeUnits) ||
              (kind === "link" && !isValidHttpUrl(text))) return this.fail("invalid_metadata");
        }
        this.complete = { blob, fileName: this.options.fileName, size: blob.size, chunkCount: message.chunkCount, kind, ...(text === undefined ? {} : { text }) };
        this.payloads = [];
        return { ok: true, file: this.complete };
      } catch { return this.fail("assembly_failed"); }
    }
    return { ok: false, failure: "unexpected_control" };
  }
  acceptFrame(frame: BinaryChunkFrame): { ok: boolean; failure?: string } {
    if (this.disposed || !this.options.isAuthorized() || !this.started || this.ended || frame.sessionId !== this.options.sessionId || frame.transferId !== this.options.transferId)
      return this.fail("unauthorized");
    const expectedLength = Math.min(this.payloadSize, this.options.expectedBytes - this.received);
    if (this.payloads.length >= TRANSFER_MAX_CHUNK_COUNT || frame.sequence !== this.payloads.length || frame.offset !== BigInt(this.received) || expectedLength <= 0 || frame.payload.byteLength !== expectedLength || this.received + frame.payload.byteLength > this.options.expectedBytes)
      return this.fail("invalid_sequence");
    this.payloads.push(frame.payload.slice());
    this.received += frame.payload.byteLength;
    this.options.onProgress?.(this.received);
    return { ok: true };
  }
  dispose(): void { this.disposed = true; this.payloads = []; this.received = 0; this.complete = null; }
  discardIncomplete(): void { if (!this.complete) { this.payloads = []; this.received = 0; this.disposed = true; } }
  private fail(failure: string): { ok: false; failure: string } { this.payloads = []; this.received = 0; this.disposed = true; return { ok: false, failure }; }
}

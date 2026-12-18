import type { ReceivedFile } from "./fileReceiver";
import { isValidHttpUrl, validateTextContent } from "../model/contentValidation";

export const RECEIVED_FILE_LIMITS = Object.freeze({
  maxFiles: 5,
  maxRetainedBytes: 157_286_400,
  maxFileBytes: 104_857_600,
  maxEstimatedBytes: 536_870_912,
  assemblyMultiplier: 4,
});
export const RECEIVED_TEXT_LINK_LIMITS = Object.freeze({ maxItems: 50, maxRetainedBytes: 1_048_576, maxItemBytes: 30_000, maxUtf16CodeUnits: 10_000 });
export type BackendCompletionStatus = "Pending" | "Completed" | "Unconfirmed" | "Failed";
export interface CompletedFileRecord {
  readonly id: string; readonly sessionId: string; readonly transferId: string;
  readonly kind: "File" | "Text" | "Link"; readonly fileName: string | null; readonly size: number; readonly utf16CodeUnits: number | null; readonly chunkCount: number;
  readonly estimatedMemoryBytes: number;
  readonly contentRevision: number; readonly backendStatus: BackendCompletionStatus;
}
export interface ReceivedFilesSnapshot {
  readonly items: readonly CompletedFileRecord[]; readonly retainedBytes: number;
  readonly reservedCount: number; readonly reservedPayloadBytes: number;
  readonly estimatedAssemblyBytes: number; readonly canReserveAnotherFile: boolean;
  readonly textLinkItems: number; readonly textLinkRetainedBytes: number; readonly textLinkReservedItems: number; readonly textLinkReservedBytes: number; readonly canReserveTextLink: boolean;
  readonly textLinkEstimatedBytes: number;
}
interface Reservation {
  readonly id: string; readonly sessionId: string; readonly transferId: string;
  readonly declaredBytes: number; readonly expectedFileName: string | null; readonly assemblyBytes: number; readonly kind: "File" | "Text" | "Link"; readonly utf16CodeUnits: number | null;
}
interface RetainedEntry { readonly record: CompletedFileRecord; readonly file: ReceivedFile; url: string | null; timer: ReturnType<typeof setTimeout> | null; }
export type ReservationToken = string;
const URL_RETENTION_MS = 60_000;

/** Tab-scoped owner for received Blobs, capacity reservations, metadata and explicit-download URLs. */
export class CompletedFileOwner {
  private readonly entries = new Map<string, RetainedEntry>();
  private readonly reservations = new Map<ReservationToken, Reservation>();
  private snapshotValue: ReceivedFilesSnapshot = makeSnapshot([], 0, 0, 0, 0, 0, 0, 0, 0, 0);
  private disposed = false;
  private contentRevision = 0;
  private readonly listeners = new Set<() => void>();
  getSnapshot = (): ReceivedFilesSnapshot => this.snapshotValue;
  hasRetainedTransfer(sessionId: string, transferId: string): boolean {
    return [...this.entries.values()].some(({ record }) => record.sessionId === sessionId && record.transferId === transferId);
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  reserve(sessionId: string, transferId: string, declaredBytes: number, expectedFileName: string | null = null): ReservationToken | null {
    if (!this.canReserve(sessionId, transferId, declaredBytes)) return null;
    const id = crypto.randomUUID();
    this.reservations.set(id, { id, sessionId, transferId, declaredBytes, expectedFileName, assemblyBytes: declaredBytes * RECEIVED_FILE_LIMITS.assemblyMultiplier, kind: "File", utf16CodeUnits: null });
    this.refresh();
    return id;
  }

  reserveTextLink(sessionId: string, transferId: string, kind: "Text" | "Link", declaredBytes: number, utf16CodeUnits: number): ReservationToken | null {
    if (!this.canReserveTextLink(sessionId, transferId, kind, declaredBytes, utf16CodeUnits)) return null;
    const id = crypto.randomUUID();
    this.reservations.set(id, { id, sessionId, transferId, declaredBytes, expectedFileName: null, assemblyBytes: estimateTextLinkReservation(declaredBytes, utf16CodeUnits), kind, utf16CodeUnits });
    this.refresh(); return id;
  }

  canReserveTextLink(sessionId: string, transferId: string, kind: "Text" | "Link", declaredBytes: number, utf16CodeUnits: number): boolean {
    if (this.disposed || !sessionId || !transferId || !Number.isSafeInteger(declaredBytes) || declaredBytes < 0 || declaredBytes > RECEIVED_TEXT_LINK_LIMITS.maxItemBytes ||
        !Number.isSafeInteger(utf16CodeUnits) || utf16CodeUnits < 0 || utf16CodeUnits > RECEIVED_TEXT_LINK_LIMITS.maxUtf16CodeUnits ||
        declaredBytes < utf16CodeUnits || declaredBytes > utf16CodeUnits * 3 || (kind === "Link" && utf16CodeUnits === 0) || this.hasRetainedTransfer(sessionId, transferId)) return false;
    if ([...this.reservations.values()].some((item) => item.sessionId === sessionId && item.transferId === transferId)) return false;
    const items = [...this.entries.values()].filter(({ record }) => record.kind !== "File");
    const reservations = [...this.reservations.values()].filter((item) => item.kind !== "File");
    return items.length + reservations.length < RECEIVED_TEXT_LINK_LIMITS.maxItems &&
      items.reduce((sum, item) => sum + item.record.size, 0) + reservations.reduce((sum, item) => sum + item.declaredBytes, 0) + declaredBytes <= RECEIVED_TEXT_LINK_LIMITS.maxRetainedBytes;
  }

  canReserve(sessionId: string, transferId: string, declaredBytes: number): boolean {
    if (this.disposed || !sessionId || !transferId || !Number.isSafeInteger(declaredBytes) || declaredBytes < 0 || declaredBytes > RECEIVED_FILE_LIMITS.maxFileBytes) return false;
    const retainedBytes = this.snapshotValue.retainedBytes;
    const reservedPayload = this.snapshotValue.reservedPayloadBytes;
    const estimated = this.snapshotValue.estimatedAssemblyBytes;
    if (this.hasRetainedTransfer(sessionId, transferId)) return false;
    if (this.reservations.size > 0 && [...this.reservations.values()].some((item) => item.sessionId === sessionId && item.transferId === transferId)) return false;
    const fileEntries = [...this.entries.values()].filter(({ record }) => record.kind === "File").length;
    const fileReservations = [...this.reservations.values()].filter((item) => item.kind === "File").length;
    if (fileEntries + fileReservations + 1 > RECEIVED_FILE_LIMITS.maxFiles ||
        retainedBytes + reservedPayload + declaredBytes > RECEIVED_FILE_LIMITS.maxRetainedBytes ||
        retainedBytes + estimated + declaredBytes * RECEIVED_FILE_LIMITS.assemblyMultiplier > RECEIVED_FILE_LIMITS.maxEstimatedBytes) return false;
    return true;
  }

  releaseReservation(token: ReservationToken): boolean {
    if (this.disposed || !this.reservations.delete(token)) return false;
    this.refresh(); return true;
  }

  releaseReservations(sessionId: string, transferId: string): void {
    let changed = false;
    for (const [token, reservation] of this.reservations) if (reservation.sessionId === sessionId && reservation.transferId === transferId) {
      this.reservations.delete(token); changed = true;
    }
    if (changed) this.refresh();
  }

  retainReserved(token: ReservationToken, file: ReceivedFile, backendStatus: BackendCompletionStatus = "Pending"): string | null {
    if (this.disposed) return null;
    const reservation = this.reservations.get(token);
    if (!reservation || reservation.kind !== "File" || file.size !== reservation.declaredBytes || file.blob.size !== reservation.declaredBytes ||
        (reservation.expectedFileName !== null && file.fileName !== reservation.expectedFileName)) return null;
    this.reservations.delete(token);
    const id = crypto.randomUUID();
    const record: CompletedFileRecord = Object.freeze({ id, sessionId: reservation.sessionId, transferId: reservation.transferId,
      kind: "File", fileName: file.fileName, size: file.size, utf16CodeUnits: null, chunkCount: file.chunkCount, estimatedMemoryBytes: file.size,
      contentRevision: ++this.contentRevision, backendStatus });
    this.entries.set(id, { record, file, url: null, timer: null });
    this.refresh(); return id;
  }

  retainTextLinkReserved(token: ReservationToken, content: ReceivedFile, backendStatus: BackendCompletionStatus = "Pending"): string | null {
    if (this.disposed) return null;
    const reservation = this.reservations.get(token);
    if (!reservation || reservation.kind === "File" || content.kind !== reservation.kind.toLowerCase() || content.text === undefined ||
        content.size !== reservation.declaredBytes || content.blob.size !== reservation.declaredBytes || content.text.length !== reservation.utf16CodeUnits) return null;
    const validated = validateTextContent(content.text);
    if (!validated.valid || validated.content.utf8.byteLength !== content.size || (reservation.kind === "Link" && !isValidHttpUrl(content.text))) return null;
    this.reservations.delete(token);
    const id = crypto.randomUUID();
    const record: CompletedFileRecord = Object.freeze({ id, sessionId: reservation.sessionId, transferId: reservation.transferId,
      kind: reservation.kind, fileName: null, size: content.size, utf16CodeUnits: content.text.length, chunkCount: content.chunkCount,
      estimatedMemoryBytes: estimateTextLinkRetained(content.size, content.text.length),
      contentRevision: ++this.contentRevision, backendStatus });
    this.entries.set(id, { record, file: content, url: null, timer: null }); this.refresh(); return id;
  }

  getText(id: string): string | null { const entry = this.entries.get(id); return entry?.record.kind !== "File" ? entry?.file.text ?? null : null; }

  setBackendStatus(sessionId: string, transferId: string, backendStatus: BackendCompletionStatus): void {
    const entry = [...this.entries.values()].find((candidate) => candidate.record.sessionId === sessionId && candidate.record.transferId === transferId);
    if (!entry || this.disposed || entry.record.backendStatus === backendStatus) return;
    const record = Object.freeze({ ...entry.record, backendStatus });
    this.entries.set(record.id, { ...entry, record }); this.refresh();
  }

  createDownloadUrl(id: string): string | null {
    const entry = this.entries.get(id);
    if (!entry || this.disposed) return null;
    if (!entry.url) entry.url = URL.createObjectURL(new Blob([entry.file.blob], { type: "application/octet-stream" }));
    if (entry.timer !== null) clearTimeout(entry.timer);
    const url = entry.url;
    entry.timer = setTimeout(() => this.revokeEntryUrl(id, url), URL_RETENTION_MS);
    return url;
  }

  finishDownload(id: string, url: string): void { this.revokeEntryUrl(id, url); }

  remove(id: string): boolean {
    const entry = this.entries.get(id); if (!entry) return false;
    this.revokeEntry(entry); this.entries.delete(id); this.refresh(); return true;
  }

  clearAll(): void {
    const settled = [...this.entries.values()].filter((entry) => entry.record.backendStatus !== "Pending");
    if (settled.length === 0) return;
    for (const entry of settled) { this.revokeEntry(entry); this.entries.delete(entry.record.id); }
    this.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) this.revokeEntry(entry);
    this.entries.clear(); this.reservations.clear(); this.snapshotValue = makeSnapshot([], 0, 0, 0, 0, 0, 0, 0, 0, 0);
    this.notify(); this.listeners.clear();
  }

  private revokeEntryUrl(id: string, url: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.url !== url) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null; entry.url = null; URL.revokeObjectURL(url);
  }
  private revokeEntry(entry: RetainedEntry): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    if (entry.url) URL.revokeObjectURL(entry.url);
    entry.url = null;
  }
  private refresh(): void {
    const items = Object.freeze([...this.entries.values()].map(({ record }) => record));
    const files = items.filter((item) => item.kind === "File");
    const textLinks = items.filter((item) => item.kind !== "File");
    const reservations = [...this.reservations.values()];
    const fileReservations = reservations.filter((item) => item.kind === "File");
    const textReservations = reservations.filter((item) => item.kind !== "File");
    const retainedBytes = files.reduce((sum, item) => sum + item.size, 0);
    const reservedPayloadBytes = fileReservations.reduce((sum, value) => sum + value.declaredBytes, 0);
    const estimatedAssemblyBytes = fileReservations.reduce((sum, value) => sum + value.assemblyBytes, 0);
    const textLinkEstimatedBytes = textLinks.reduce((sum, item) => sum + item.estimatedMemoryBytes, 0) + textReservations.reduce((sum, item) => sum + item.assemblyBytes, 0);
    this.snapshotValue = makeSnapshot(items, retainedBytes, fileReservations.length, reservedPayloadBytes, estimatedAssemblyBytes,
      textLinks.length, textLinks.reduce((sum, item) => sum + item.size, 0), textReservations.length, textReservations.reduce((sum, item) => sum + item.declaredBytes, 0), textLinkEstimatedBytes);
    this.notify();
  }
  private notify(): void { for (const listener of this.listeners) listener(); }
}

function makeSnapshot(items: readonly CompletedFileRecord[], retainedBytes: number, reservedCount: number, reservedPayloadBytes: number, estimatedAssemblyBytes: number,
  textLinkItems: number, textLinkRetainedBytes: number, textLinkReservedItems: number, textLinkReservedBytes: number, textLinkEstimatedBytes: number): ReceivedFilesSnapshot {
  return Object.freeze({ items, retainedBytes, reservedCount, reservedPayloadBytes, estimatedAssemblyBytes,
    textLinkItems, textLinkRetainedBytes, textLinkReservedItems, textLinkReservedBytes,
    textLinkEstimatedBytes,
    canReserveAnotherFile: items.filter((item) => item.kind === "File").length + reservedCount < RECEIVED_FILE_LIMITS.maxFiles &&
      retainedBytes + reservedPayloadBytes <= RECEIVED_FILE_LIMITS.maxRetainedBytes &&
      retainedBytes + estimatedAssemblyBytes <= RECEIVED_FILE_LIMITS.maxEstimatedBytes,
    canReserveTextLink: textLinkItems + textLinkReservedItems < RECEIVED_TEXT_LINK_LIMITS.maxItems &&
      textLinkRetainedBytes + textLinkReservedBytes <= RECEIVED_TEXT_LINK_LIMITS.maxRetainedBytes });
}

function estimateTextLinkReservation(bytes: number, utf16CodeUnits: number): number { return bytes * 4 + utf16CodeUnits * 2 + 512; }
function estimateTextLinkRetained(bytes: number, utf16CodeUnits: number): number { return bytes * 2 + utf16CodeUnits * 2 + 512; }

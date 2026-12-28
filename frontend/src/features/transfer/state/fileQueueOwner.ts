import { isValidFileName } from "../model/transferContracts";
import {
  FILE_QUEUE_LIMITS,
  type FileQueueAddResult,
  type FileQueueAdmissionCandidate,
  type FileQueueBinding,
  type FileQueueOutcome,
  type FileQueuePauseReason,
  type FileQueueSnapshot,
  type FileQueueItemSnapshot,
} from "../model/fileQueueState";

interface OwnedItem {
  readonly id: string;
  readonly fileName: string;
  readonly size: number;
  readonly mimeHint: string | null;
  file: File | null;
  status: FileQueueItemSnapshot["status"];
  transferId: string | null;
}

type QueueListener = () => void;

/** Tab-memory owner for staged File references. Snapshots never expose File objects. */
export class FileQueueOwner {
  private readonly binding: FileQueueBinding;
  private readonly items: OwnedItem[] = [];
  private readonly listeners = new Set<QueueListener>();
  private snapshotValue: FileQueueSnapshot = makeSnapshot("Empty", [], null, null, null, false, null);
  private status: FileQueueSnapshot["status"] = "Empty";
  private pendingAdmissionItemId: string | null = null;
  private activeItemId: string | null = null;
  private uncertainItemId: string | null = null;
  private stopAdvancement = false;
  private pauseReason: FileQueuePauseReason | null = null;
  private disposed = false;

  constructor(binding: FileQueueBinding) {
    if (!validBinding(binding)) throw new TypeError("A valid session binding is required.");
    this.binding = Object.freeze({ sessionId: binding.sessionId, participantId: binding.participantId, generation: binding.generation });
  }

  getSnapshot = (): FileQueueSnapshot => this.snapshotValue;
  subscribe = (listener: QueueListener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  add(files: readonly File[], binding: FileQueueBinding): FileQueueAddResult {
    if (!this.matches(binding)) return { kind: "rejected", reason: "stale_binding" };
    if (this.status !== "Empty" && this.status !== "Ready") return { kind: "rejected", reason: "invalid_state" };
    if (!Array.isArray(files)) return { kind: "rejected", reason: "invalid_metadata" };
    if (files.length === 0) return { kind: "rejected", reason: "empty_selection" };

    const validated: Array<{ file: File; fileName: string; size: number; mimeHint: string | null }> = [];
    for (const file of files) {
      if (!file || typeof file.name !== "string" || !isValidFileName(file.name) || !Number.isSafeInteger(file.size) || file.size < 0 ||
          !Number.isSafeInteger(file.lastModified) || typeof file.type !== "string") return { kind: "rejected", reason: "invalid_metadata" };
      const mimeHint = file.type.length === 0 ? null : /^[\x20-\x7e]{1,127}$/u.test(file.type) ? file.type : null;
      if (file.type.length > 0 && mimeHint === null) return { kind: "rejected", reason: "invalid_metadata" };
      validated.push({ file, fileName: file.name.normalize("NFC"), size: file.size, mimeHint });
    }

    const unique: typeof validated = [];
    let skippedDuplicates = 0;
    for (const candidate of validated) {
      const duplicate = this.items.some((item) => item.file !== null && sameProbableFile(item.file, candidate.file)) ||
        unique.some((item) => sameProbableFile(item.file, candidate.file));
      if (duplicate) skippedDuplicates += 1;
      else unique.push(candidate);
    }
    if (unique.length === 0) return { kind: "duplicates-only", skippedDuplicates };

    if (unique.some((item) => item.size > FILE_QUEUE_LIMITS.maxFileBytes)) return { kind: "rejected", reason: "file_too_large" };
    if (this.items.length + unique.length > FILE_QUEUE_LIMITS.maxItems) return { kind: "rejected", reason: "too_many_items" };
    const addedBytes = unique.reduce((sum, item) => sum + item.size, 0);
    const currentBytes = this.items.reduce((sum, item) => sum + item.size, 0);
    if (currentBytes + addedBytes > FILE_QUEUE_LIMITS.maxAggregateBytes) return { kind: "rejected", reason: "aggregate_too_large" };

    const created = unique.map((item) => ({ ...item, id: this.uniqueId(), status: "Queued" as const, transferId: null }));
    this.items.push(...created);
    this.status = "Ready";
    this.publish();
    return { kind: "added", itemIds: Object.freeze(created.map((item) => item.id)), skippedDuplicates };
  }

  /** Removes only an unadmitted item. Batch membership is frozen after initiation. */
  remove(itemId: string, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || !["Ready", "Starting", "Running", "Paused", "Uncertain"].includes(this.status) ||
        itemId === this.pendingAdmissionItemId || itemId === this.activeItemId) return false;
    const index = this.items.findIndex((item) => item.id === itemId && item.status === "Queued");
    if (index < 0) return false;
    const [item] = this.items.splice(index, 1);
    if (item) item.file = null;
    if (this.items.length === 0 && this.status === "Ready") this.status = "Empty";
    this.publish();
    return true;
  }

  /** Explicitly begins an admission. This method has no networking or transfer side effects. */
  beginAdmission(binding: FileQueueBinding): FileQueueAdmissionCandidate | null {
    if (!this.matches(binding) || this.stopAdvancement || this.pendingAdmissionItemId !== null || this.activeItemId !== null ||
        (this.status !== "Ready" && this.status !== "Running")) return null;
    const item = this.items.find((candidate) => candidate.status === "Queued" && candidate.file !== null);
    if (!item?.file) {
      if (!this.items.some((candidate) => candidate.status === "Queued")) this.status = "Finished";
      this.publish();
      return null;
    }
    this.status = "Starting";
    this.pendingAdmissionItemId = item.id;
    this.uncertainItemId = null;
    this.pauseReason = null;
    this.publish();
    return Object.freeze({ itemId: item.id, file: item.file, fileName: item.fileName, size: item.size, mimeHint: item.mimeHint });
  }

  /** Binds the exact backend identity returned by future coordinator integration. */
  confirmAdmission(itemId: string, transferId: string, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || !transferId || this.pendingAdmissionItemId !== itemId || this.activeItemId !== null ||
        (this.status !== "Starting" && this.status !== "Paused" && this.status !== "Uncertain" && this.status !== "Cancelled")) return false;
    const item = this.findItem(itemId);
    if (!item || item.status !== "Queued") return false;
    item.status = "Active";
    item.transferId = transferId;
    this.pendingAdmissionItemId = null;
    this.uncertainItemId = null;
    this.activeItemId = itemId;
    this.status = this.stopAdvancement ? "Cancelled" : this.pauseReason === "transport_interrupted" ? "Paused" : "Running";
    this.publish();
    return true;
  }

  /** A definitive non-admission pauses for an explicit retry/continue decision. */
  rejectAdmission(itemId: string, reason: FileQueuePauseReason, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || this.pendingAdmissionItemId !== itemId || this.activeItemId !== null ||
        (this.status !== "Starting" && this.status !== "Paused" && this.status !== "Cancelled")) return false;
    const item = this.findItem(itemId);
    if (!item || item.status !== "Queued") return false;
    this.pendingAdmissionItemId = null;
    if (this.stopAdvancement || this.status === "Cancelled") {
      item.status = "Cancelled";
      item.file = null;
      this.status = "Cancelled";
    } else {
      this.status = "Paused";
      if (this.pauseReason !== "transport_interrupted") this.pauseReason = reason;
    }
    this.publish();
    return true;
  }

  markAdmissionUncertain(itemId: string, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || (this.status !== "Starting" && this.status !== "Paused" && this.status !== "Cancelled") ||
        this.pendingAdmissionItemId !== itemId || this.activeItemId !== null) return false;
    this.status = "Uncertain";
    this.uncertainItemId = itemId;
    this.publish();
    return true;
  }

  /** Reconciliation proved that the pending admission was not created. */
  resolveAdmissionAbsent(itemId: string, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || (this.status !== "Uncertain" && this.status !== "Cancelled") ||
        this.uncertainItemId !== itemId || this.pendingAdmissionItemId !== itemId) return false;
    const item = this.findItem(itemId);
    if (!item || item.status !== "Queued") return false;
    this.pendingAdmissionItemId = null;
    this.uncertainItemId = null;
    if (this.stopAdvancement) {
      item.status = "Cancelled";
      item.file = null;
      this.status = "Cancelled";
    } else {
      this.status = "Paused";
      if (this.pauseReason !== "transport_interrupted") this.pauseReason = "admission_rejected";
    }
    this.publish();
    return true;
  }

  markActiveUncertain(itemId: string, transferId: string, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || (this.status !== "Running" && this.status !== "Paused" && this.status !== "Cancelled") ||
        this.activeItemId !== itemId || !this.matchesTransfer(itemId, transferId)) return false;
    this.status = "Uncertain";
    this.uncertainItemId = itemId;
    this.publish();
    return true;
  }

  /** Applies only an exact, externally reconciled terminal outcome. */
  resolveActive(itemId: string, transferId: string, outcome: FileQueueOutcome, binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || !["Running", "Paused", "Uncertain", "Cancelled"].includes(this.status) ||
        this.activeItemId !== itemId || !this.matchesTransfer(itemId, transferId)) return false;
    const item = this.findItem(itemId);
    if (!item || item.status !== "Active") return false;
    item.status = outcome;
    item.file = null;
    item.transferId = null;
    this.activeItemId = null;
    this.uncertainItemId = null;
    if (this.stopAdvancement || this.status === "Cancelled") this.status = "Cancelled";
    else if (outcome === "Completed") {
      const hasRemaining = this.items.some((candidate) => candidate.status === "Queued");
      this.status = hasRemaining && this.pauseReason === "transport_interrupted" ? "Paused" : hasRemaining ? "Running" : "Finished";
      if (!hasRemaining) this.pauseReason = null;
    } else {
      this.status = "Paused";
      this.pauseReason = this.pauseReason === "transport_interrupted" ? "transport_interrupted" : outcome.toLowerCase() as FileQueuePauseReason;
    }
    this.publish();
    return true;
  }

  continueAfterResolvedOutcome(binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || this.status !== "Paused" || this.activeItemId !== null || this.pendingAdmissionItemId !== null || this.stopAdvancement) return false;
    if (!this.items.some((item) => item.status === "Queued")) this.status = "Finished";
    else this.status = "Running";
    this.pauseReason = null;
    this.publish();
    return true;
  }

  /** Stops automatic queue advancement while preserving an active identity and all unsent files. */
  pauseForTransportInterruption(binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || ["Empty", "Finished", "Cancelled", "Invalidated"].includes(this.status)) return false;
    if (this.status === "Uncertain") {
      this.pauseReason = "transport_interrupted";
    } else {
      this.status = "Paused";
      this.pauseReason = "transport_interrupted";
    }
    this.publish();
    return true;
  }

  /** Stops queued work immediately; an active transfer is left for the existing coordinator controls. */
  cancelRemaining(binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || ["Empty", "Finished", "Cancelled", "Invalidated"].includes(this.status)) return false;
    this.stopAdvancement = true;
    for (const item of this.items) {
      if (item.status === "Queued" && item.id !== this.pendingAdmissionItemId) {
        item.status = "Cancelled";
        item.file = null;
      }
    }
    if (this.uncertainItemId !== null) this.status = "Uncertain";
    else if (this.activeItemId !== null || this.pendingAdmissionItemId === null) this.status = "Cancelled";
    this.publish();
    return true;
  }

  /** Drops all remaining queue references without claiming an uncertain item succeeded. */
  discard(binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || ["Empty", "Finished", "Cancelled", "Invalidated"].includes(this.status)) return false;
    this.stopAdvancement = true;
    for (const item of this.items) {
      if (item.status === "Queued" && item.id !== this.pendingAdmissionItemId) item.status = "Skipped";
      item.file = null;
    }
    this.status = "Cancelled";
    this.publish();
    return true;
  }

  /** Explicitly releases a fully resolved batch so this session can stage another one. */
  clearResolvedBatch(binding: FileQueueBinding): boolean {
    const resolvedPausedBatch = this.status === "Paused" && !this.items.some((item) => item.status === "Queued");
    if (!this.matches(binding) || (this.status !== "Finished" && this.status !== "Cancelled" && !resolvedPausedBatch) ||
        this.activeItemId !== null || this.pendingAdmissionItemId !== null || this.uncertainItemId !== null) return false;
    this.clearReferences();
    this.items.length = 0;
    this.status = "Empty";
    this.stopAdvancement = false;
    this.pauseReason = null;
    this.publish();
    return true;
  }

  invalidate(binding: FileQueueBinding): boolean {
    if (!this.matches(binding) || this.status === "Invalidated") return false;
    this.clearReferences();
    this.items.length = 0;
    this.status = "Invalidated";
    this.pendingAdmissionItemId = null;
    this.activeItemId = null;
    this.uncertainItemId = null;
    this.stopAdvancement = true;
    this.pauseReason = null;
    this.publish();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.clearReferences();
    this.items.length = 0;
    this.status = "Invalidated";
    this.pendingAdmissionItemId = null;
    this.activeItemId = null;
    this.uncertainItemId = null;
    this.stopAdvancement = true;
    this.pauseReason = null;
    this.disposed = true;
    this.publish();
    this.listeners.clear();
  }

  private uniqueId(): string {
    let id: string;
    do { id = crypto.randomUUID(); } while (this.items.some((item) => item.id === id));
    return id;
  }

  private findItem(itemId: string): OwnedItem | undefined { return this.items.find((item) => item.id === itemId); }
  private matchesTransfer(itemId: string, transferId: string): boolean {
    return transferId.length > 0 && this.findItem(itemId)?.transferId === transferId;
  }
  private matches(binding: FileQueueBinding): boolean {
    return !this.disposed && binding.sessionId === this.binding.sessionId && binding.participantId === this.binding.participantId &&
      binding.generation === this.binding.generation;
  }
  private clearReferences(): void { for (const item of this.items) item.file = null; }
  private publish(): void {
    this.snapshotValue = makeSnapshot(this.status, this.items, this.activeItemId, this.pendingAdmissionItemId, this.uncertainItemId,
      this.stopAdvancement, this.pauseReason);
    for (const listener of this.listeners) listener();
  }
}

function sameProbableFile(left: File, right: File): boolean {
  return left.name === right.name && left.size === right.size && left.lastModified === right.lastModified;
}

function validBinding(binding: FileQueueBinding): boolean {
  return !!binding && typeof binding.sessionId === "string" && binding.sessionId.length > 0 &&
    typeof binding.participantId === "string" && binding.participantId.length > 0 && Number.isSafeInteger(binding.generation) && binding.generation >= 0;
}

function makeSnapshot(status: FileQueueSnapshot["status"], items: readonly OwnedItem[], activeItemId: string | null,
  pendingAdmissionItemId: string | null, uncertainItemId: string | null, stopAdvancement: boolean,
  pauseReason: FileQueuePauseReason | null): FileQueueSnapshot {
  const safeItems = Object.freeze(items.map((item) => Object.freeze({ id: item.id, fileName: item.fileName, size: item.size,
    mimeHint: item.mimeHint, status: item.status })));
  return Object.freeze({ status, items: safeItems, itemCount: items.length, totalDeclaredBytes: items.reduce((sum, item) => sum + item.size, 0),
    completedCount: items.filter((item) => item.status === "Completed").length,
    unsuccessfulCount: items.filter((item) => ["Rejected", "Cancelled", "Failed", "Skipped"].includes(item.status)).length,
    queuedCount: items.filter((item) => item.status === "Queued").length,
    activeItemId, pendingAdmissionItemId, uncertainItemId, stopAdvancement, pauseReason });
}

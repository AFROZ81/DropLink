export const FILE_QUEUE_LIMITS = Object.freeze({
  maxItems: 5,
  maxAggregateBytes: 262_144_000,
  maxFileBytes: 104_857_600,
});

export type FileQueueBatchStatus = "Empty" | "Ready" | "Starting" | "Running" | "Paused" | "Uncertain" | "Finished" | "Cancelled" | "Invalidated";
export type FileQueueItemStatus = "Queued" | "Active" | "Completed" | "Rejected" | "Cancelled" | "Failed" | "Skipped";
export type FileQueueOutcome = "Completed" | "Rejected" | "Cancelled" | "Failed";
export type FileQueuePauseReason = "admission_rejected" | "contention" | "capacity_exhausted" | "transport_unavailable" | "transport_interrupted" | "rejected" | "cancelled" | "failed";

/** Identity is private to one exact session generation; it is not a credential. */
export interface FileQueueBinding {
  readonly sessionId: string;
  readonly participantId: string;
  readonly generation: number;
}

/** Render-safe metadata. The browser File reference is deliberately absent. */
export interface FileQueueItemSnapshot {
  readonly id: string;
  readonly fileName: string;
  readonly size: number;
  readonly mimeHint: string | null;
  readonly status: FileQueueItemStatus;
}

export interface FileQueueSnapshot {
  readonly status: FileQueueBatchStatus;
  readonly items: readonly FileQueueItemSnapshot[];
  /** Counts every batch member, including terminal items whose File reference was released. */
  readonly itemCount: number;
  readonly totalDeclaredBytes: number;
  readonly completedCount: number;
  readonly unsuccessfulCount: number;
  readonly queuedCount: number;
  readonly activeItemId: string | null;
  readonly pendingAdmissionItemId: string | null;
  readonly uncertainItemId: string | null;
  readonly stopAdvancement: boolean;
  readonly pauseReason: FileQueuePauseReason | null;
}

export interface FileQueueAdmissionCandidate {
  readonly itemId: string;
  readonly file: File;
  readonly fileName: string;
  readonly size: number;
  readonly mimeHint: string | null;
}

export type FileQueueAddFailure =
  | "stale_binding"
  | "invalid_state"
  | "empty_selection"
  | "invalid_metadata"
  | "file_too_large"
  | "too_many_items"
  | "aggregate_too_large";

export type FileQueueAddResult =
  | { readonly kind: "added"; readonly itemIds: readonly string[]; readonly skippedDuplicates: number }
  | { readonly kind: "duplicates-only"; readonly skippedDuplicates: number }
  | { readonly kind: "rejected"; readonly reason: FileQueueAddFailure };

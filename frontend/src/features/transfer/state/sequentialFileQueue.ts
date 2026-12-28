import type { FileQueueAddResult, FileQueueAdmissionCandidate, FileQueueBinding, FileQueueOutcome, FileQueueSnapshot } from "../model/fileQueueState";
import { FileQueueOwner } from "./fileQueueOwner";
import type { ExactTransferReadResult, QueueFileAdmissionResult, TransferCoordinator } from "./transferCoordinator";
import type { TransferState } from "../model/transferState";
import type { TransferSnapshot } from "../model/transferContracts";

export interface SequentialQueueCoordinator {
  readonly isQuiescent: boolean;
  getSnapshot(): TransferState;
  subscribe(listener: () => void): () => void;
  requestFileTransferWithIdentity(file: File, binding: FileQueueBinding): Promise<QueueFileAdmissionResult>;
  reconcileQueueTransfer(transferId: string, binding: FileQueueBinding): Promise<ExactTransferReadResult>;
  reconcileCurrent(preserveError?: boolean, userInitiated?: boolean): Promise<void>;
}

export type SequentialQueueCoordinatorSource = Pick<TransferCoordinator,
  "isQuiescent" | "getSnapshot" | "subscribe" | "requestFileTransferWithIdentity" | "reconcileQueueTransfer" | "reconcileCurrent">;

const EMPTY_SNAPSHOT: FileQueueSnapshot = Object.freeze({ status: "Empty", items: Object.freeze([]), itemCount: 0, totalDeclaredBytes: 0,
  completedCount: 0, unsuccessfulCount: 0, queuedCount: 0, activeItemId: null, pendingAdmissionItemId: null,
  uncertainItemId: null, stopAdvancement: false, pauseReason: null });

interface ActiveQueueItem {
  readonly itemId: string;
  readonly transferId: string;
  readonly transferRevision: number;
  readonly minimumSessionRevision: number;
  readonly binding: FileQueueBinding;
}

/** Coordinates one bounded queue over the existing coordinator. It never performs transfer I/O itself. */
export class SequentialFileQueue {
  private readonly coordinator: SequentialQueueCoordinator;
  private owner: FileQueueOwner | null = null;
  private ownerBinding: FileQueueBinding | null = null;
  private liveBinding: FileQueueBinding | null = null;
  private ownerUnsubscribe: (() => void) | null = null;
  private coordinatorUnsubscribe: (() => void) | null = null;
  private snapshotValue = EMPTY_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private active: ActiveQueueItem | null = null;
  private admissionTask: Promise<boolean> | null = null;
  private exactReadInFlight: string | null = null;
  private attemptedExactRead = new Set<string>();
  private disposed = false;

  constructor(coordinator: SequentialQueueCoordinator) {
    this.coordinator = coordinator;
  }

  getSnapshot = (): FileQueueSnapshot => this.snapshotValue;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  bind(binding: FileQueueBinding | null): void {
    if (this.disposed) return;
    if (binding && this.ownerBinding && sameBinding(binding, this.ownerBinding) && this.owner) {
      this.liveBinding = Object.freeze({ sessionId: binding.sessionId, participantId: binding.participantId, generation: binding.generation });
      this.ensureCoordinatorSubscription();
      return;
    }
    this.invalidateCurrent();
    if (binding) {
      this.liveBinding = Object.freeze({ sessionId: binding.sessionId, participantId: binding.participantId, generation: binding.generation });
      this.ownerBinding = this.liveBinding;
      this.owner = new FileQueueOwner(this.ownerBinding);
      this.ownerUnsubscribe = this.owner.subscribe(() => this.publishOwnerSnapshot());
      this.publishOwnerSnapshot();
      this.ensureCoordinatorSubscription();
    }
  }

  add(files: readonly File[]): FileQueueAddResult {
    const owner = this.currentOwner();
    const binding = this.currentBinding();
    if (!owner || !binding) return { kind: "rejected", reason: "stale_binding" };
    const transfer = this.coordinator.getSnapshot();
    if (transfer.selectedFile !== null || transfer.selectedText !== null) return { kind: "rejected", reason: "invalid_state" };
    return owner.add(files, binding);
  }

  remove(itemId: string): boolean {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    return !!owner && !!binding && owner.remove(itemId, binding);
  }

  start(): Promise<boolean> { return this.beginExplicitAdmission("start"); }

  continue(): Promise<boolean> {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    if (!owner || !binding || !owner.continueAfterResolvedOutcome(binding)) return Promise.resolve(false);
    return this.beginExplicitAdmission("continue");
  }

  pauseForTransportInterruption(): boolean {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    return !!owner && !!binding && owner.pauseForTransportInterruption(binding);
  }

  cancelRemaining(): boolean {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    return !!owner && !!binding && owner.cancelRemaining(binding);
  }

  discard(): boolean {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    const discarded = !!owner && !!binding && owner.discard(binding);
    if (discarded && this.active === null) this.attemptedExactRead.clear();
    return discarded;
  }

  clearResolved(): boolean {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    const cleared = !!owner && !!binding && owner.clearResolvedBatch(binding);
    if (cleared) { this.active = null; this.attemptedExactRead.clear(); }
    return cleared;
  }

  /** Explicitly reconciles an exact active transfer; pending admissions without a transfer ID remain uncertain. */
  async reconcile(): Promise<boolean> {
    const owner = this.currentOwner(); const binding = this.currentBinding();
    if (!owner || !binding) return false;
    const active = this.active;
    if (!active) {
      await this.coordinator.reconcileCurrent(true, true);
      return false;
    }
    const result = await this.coordinator.reconcileQueueTransfer(active.transferId, active.binding);
    if (!this.isOwnerCurrent(owner, active.binding)) return false;
    if (result.kind === "snapshot") return this.observeExactSnapshot(owner, active, result.snapshot);
    if (result.kind === "unavailable") {
      owner.markActiveUncertain(active.itemId, active.transferId, active.binding);
      return false;
    }
    return false;
  }

  ownsOutgoingWorkflow(): boolean {
    return this.snapshotValue.status !== "Empty" && this.snapshotValue.status !== "Invalidated";
  }

  invalidateCurrent(): void {
    const owner = this.owner; const binding = this.ownerBinding;
    this.ownerUnsubscribe?.(); this.ownerUnsubscribe = null;
    if (owner && binding) owner.invalidate(binding);
    this.owner = null;
    this.ownerBinding = null;
    this.liveBinding = null;
    this.active = null;
    this.admissionTask = null;
    this.exactReadInFlight = null;
    this.attemptedExactRead.clear();
    if (owner) this.snapshotValue = owner.getSnapshot();
    this.notify();
  }

  dispose(): void {
    if (this.disposed) return;
    this.invalidateCurrent();
    this.coordinatorUnsubscribe?.(); this.coordinatorUnsubscribe = null;
    this.disposed = true;
    this.listeners.clear();
  }

  private beginExplicitAdmission(action: "start" | "continue"): Promise<boolean> {
    if (this.admissionTask) return this.admissionTask;
    const owner = this.currentOwner(); const binding = this.currentBinding();
    if (!owner || !binding) return Promise.resolve(false);
    if (action === "start" && owner.getSnapshot().status !== "Ready") return Promise.resolve(false);
    const candidate = owner.beginAdmission(binding);
    if (!candidate) return Promise.resolve(false);
    return this.runAdmission(owner, binding, candidate);
  }

  private runAdmission(owner: FileQueueOwner, binding: FileQueueBinding, candidate: FileQueueAdmissionCandidate): Promise<boolean> {
    const task = this.performAdmission(owner, binding, candidate).finally(() => {
      if (this.admissionTask === task) this.admissionTask = null;
      if (this.isOwnerCurrent(owner, binding) && owner.getSnapshot().status === "Running" && owner.getSnapshot().activeItemId === null &&
          owner.getSnapshot().queuedCount > 0 && !owner.getSnapshot().stopAdvancement) queueMicrotask(() => this.startNextAutomatically(owner, binding));
    });
    this.admissionTask = task;
    return task;
  }

  private async performAdmission(owner: FileQueueOwner, binding: FileQueueBinding, candidate: FileQueueAdmissionCandidate): Promise<boolean> {
    if (!this.isOwnerCurrent(owner, binding)) return false;
    const state = this.coordinator.getSnapshot();
    const liveBinding = this.currentBinding();
    if (!liveBinding || !sameBinding(liveBinding, binding) || state.generation !== binding.generation ||
        state.sessionId !== binding.sessionId || state.participantId !== binding.participantId) return this.pauseDefinitive(owner, candidate.itemId, "admission_rejected", binding);
    if (!state.localTransportReady) return this.pauseDefinitive(owner, candidate.itemId, "transport_unavailable", binding);
    if (state.snapshot && !isTerminal(state.snapshot.status)) return this.pauseDefinitive(owner, candidate.itemId, "contention", binding);
    if (!this.coordinator.isQuiescent || state.mutation !== "none" || state.reconciling ||
        state.admissionSequence === null || state.sessionRevision === null) return this.pauseDefinitive(owner, candidate.itemId, "admission_rejected", binding);

    const result = await this.coordinator.requestFileTransferWithIdentity(candidate.file, binding);
    if (!this.isOwnerCurrent(owner, binding)) return false;
    if (result.kind === "stale") return false;
    if (result.kind === "not-admitted") {
      const reason = result.reason === "contention" ? "contention" : result.reason === "guarded" && !this.coordinator.getSnapshot().localTransportReady
        ? "transport_unavailable" : "admission_rejected";
      return this.pauseDefinitive(owner, candidate.itemId, reason, binding);
    }
    if (result.kind === "uncertain") {
      owner.markAdmissionUncertain(candidate.itemId, binding);
      return false;
    }
    if (result.sessionId !== binding.sessionId || result.participantId !== binding.participantId || result.generation !== binding.generation ||
        !Number.isSafeInteger(result.transferRevision) || result.transferRevision < 1 ||
        !owner.confirmAdmission(candidate.itemId, result.transferId, binding)) {
      owner.markAdmissionUncertain(candidate.itemId, binding);
      return false;
    }
    this.active = { itemId: candidate.itemId, transferId: result.transferId, transferRevision: result.transferRevision,
      minimumSessionRevision: result.expectedSessionRevision, binding };
    this.observeCoordinatorState();
    return true;
  }

  private pauseDefinitive(owner: FileQueueOwner, itemId: string, reason: "admission_rejected" | "contention" | "transport_unavailable", binding: FileQueueBinding): false {
    owner.rejectAdmission(itemId, reason, binding);
    return false;
  }

  private startNextAutomatically(owner: FileQueueOwner, binding: FileQueueBinding): void {
    if (!this.isOwnerCurrent(owner, binding) || this.admissionTask || owner.getSnapshot().status !== "Running" ||
        owner.getSnapshot().activeItemId !== null || owner.getSnapshot().stopAdvancement) return;
    const candidate = owner.beginAdmission(binding);
    if (candidate) void this.runAdmission(owner, binding, candidate);
  }

  private ensureCoordinatorSubscription(): void {
    if (this.coordinatorUnsubscribe) return;
    this.coordinatorUnsubscribe = this.coordinator.subscribe(() => this.observeCoordinatorState());
  }

  private observeCoordinatorState(): void {
    const owner = this.owner; const binding = this.ownerBinding; const active = this.active;
    if (!owner || !binding || !this.isOwnerCurrent(owner, binding)) return;
    if (!active || !sameBinding(binding, active.binding)) return;
    const state = this.coordinator.getSnapshot();
    if (!this.coordinator.isQuiescent || state.mutation !== "none" || state.reconciling) return;
    const snapshot = state.snapshot;
    if (snapshot?.sessionId === binding.sessionId && snapshot.transferId === active.transferId && state.generation === binding.generation) {
      this.observeExactSnapshot(owner, active, snapshot);
      return;
    }
    this.startExactRead(owner, active);
  }

  private observeExactSnapshot(owner: FileQueueOwner, active: ActiveQueueItem, snapshot: TransferSnapshot): boolean {
    if (!this.isOwnerCurrent(owner, active.binding) || this.active !== active || snapshot.sessionId !== active.binding.sessionId ||
        snapshot.transferId !== active.transferId || snapshot.transferRevision < active.transferRevision ||
        snapshot.sessionRevision < active.minimumSessionRevision) return false;
    if (!isTerminal(snapshot.status)) return false;
    if (snapshot.status === "Completed" && (!snapshot.receiverReportedSuccess || !snapshot.senderReportedSuccess)) {
      owner.markActiveUncertain(active.itemId, active.transferId, active.binding);
      return false;
    }
    const outcome = snapshot.status as FileQueueOutcome;
    if (!owner.resolveActive(active.itemId, active.transferId, outcome, active.binding)) return false;
    this.active = null;
    if (outcome === "Completed" && owner.getSnapshot().status === "Running" && !owner.getSnapshot().stopAdvancement)
      queueMicrotask(() => this.startNextAutomatically(owner, active.binding));
    return outcome === "Completed";
  }

  private startExactRead(owner: FileQueueOwner, active: ActiveQueueItem): void {
    if (this.exactReadInFlight === active.transferId || this.attemptedExactRead.has(active.transferId)) return;
    this.exactReadInFlight = active.transferId;
    this.attemptedExactRead.add(active.transferId);
    void this.coordinator.reconcileQueueTransfer(active.transferId, active.binding).then((result) => {
      if (!this.isOwnerCurrent(owner, active.binding) || this.active !== active) return;
      if (result.kind === "snapshot") this.observeExactSnapshot(owner, active, result.snapshot);
      else if (result.kind === "unavailable") owner.markActiveUncertain(active.itemId, active.transferId, active.binding);
      else if (result.kind === "busy") this.attemptedExactRead.delete(active.transferId);
    }).finally(() => {
      if (this.exactReadInFlight === active.transferId) this.exactReadInFlight = null;
    });
  }

  private currentBinding(): FileQueueBinding | null {
    const binding = this.liveBinding;
    return binding && this.ownerBinding && sameBinding(binding, this.ownerBinding) ? binding : null;
  }

  private currentOwner(): FileQueueOwner | null {
    const binding = this.currentBinding();
    return binding && this.owner ? this.owner : null;
  }

  private isOwnerCurrent(owner: FileQueueOwner, binding: FileQueueBinding): boolean {
    return !this.disposed && this.owner === owner && this.ownerBinding !== null && sameBinding(this.ownerBinding, binding) &&
      this.currentBinding() !== null;
  }

  private publishOwnerSnapshot(): void {
    if (!this.owner) return;
    this.snapshotValue = this.owner.getSnapshot();
    this.notify();
  }

  private notify(): void { for (const listener of this.listeners) listener(); }
}

function sameBinding(left: FileQueueBinding, right: FileQueueBinding): boolean {
  return left.sessionId === right.sessionId && left.participantId === right.participantId && left.generation === right.generation;
}
function isTerminal(status: TransferSnapshot["status"]): boolean {
  return status === "Completed" || status === "Rejected" || status === "Cancelled" || status === "Failed";
}

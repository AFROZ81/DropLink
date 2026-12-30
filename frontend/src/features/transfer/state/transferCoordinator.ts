import { transferApi, type TransferRequestOptions } from "../api/transferApi";
import { SessionApiError } from "../../session/api/sessionApiErrors";
import { transportCounterToWireNumber, type TransferSnapshot, type TransferMutationResult, type TransferReconciliation, type CreateTransferRequest,
  type TransferBinding, type TransferDecisionRequest, type BoundTransferOperationRequest } from "../model/transferContracts";
import { isValidFileName, transferErrorCategory } from "../model/transferContracts";
import { validateLinkContent, validateTextContent } from "../model/contentValidation";
import { transferReducer } from "../model/transferReducer";
import { createInitialTransferState, type LocalTransferProgress, type TransferState } from "../model/transferState";
import type { SessionStatusResponse } from "../../session/model/sessionContracts";
import { FileSender, type ReceiverReadinessGate } from "../engine/fileSender";
import { FileReceiver } from "../engine/fileReceiver";
import { CompletedFileOwner } from "../engine/completedFileOwner";
import type { ReservationToken } from "../engine/completedFileOwner";
import type { DataChannelTransportMessage, DataChannelTransportResult } from "../transport/dataChannelTransport";
import { planTransferSizing, readNegotiatedMessageLimit } from "../protocol/transferProtocolConstants";
import type { TransferControlMessage } from "../protocol/transferControlMessages";
import type { FileQueueBinding } from "../model/fileQueueState";
import { createDiagnosticFlow, recordDiagnosticEvent } from "../../diagnostics/runtimeDiagnostics";

export interface TransferSessionBinding { generation: number; peerGeneration: number | null; session: SessionStatusResponse; localTransportReady: boolean; controlPlaneReady: boolean; }
export type QueueFileAdmissionResult =
  | { readonly kind: "admitted"; readonly sessionId: string; readonly participantId: string; readonly generation: number;
      readonly operationId: string; readonly admissionSequence: number; readonly expectedSessionRevision: number;
      readonly transferId: string; readonly transferRevision: number; }
  | { readonly kind: "not-admitted"; readonly reason: "guarded" | "contention" | "stale-revision" | "rate-limited" | "rejected" }
  | { readonly kind: "uncertain"; readonly operationId: string; readonly reason: "unresolved-response" | "unexpected-admission-result" }
  | { readonly kind: "stale" };
export type ExactTransferReadResult =
  | { readonly kind: "snapshot"; readonly snapshot: TransferSnapshot }
  | { readonly kind: "unavailable" }
  | { readonly kind: "stale" }
  | { readonly kind: "busy" };
export type TransferListener = () => void;
interface PendingCancellation { readonly key: string; readonly promise: Promise<boolean>; }
interface AdmissionMutationObserver {
  onResponse?(result: TransferMutationResult): void;
  onFailure?(error: unknown): void;
}
export interface TransferAuthorizationCapability {
  readonly sessionId: string; readonly transferId: string; readonly generation: number; readonly participantId: string;
  readonly role: "sender" | "receiver"; isValid(): boolean;
  allows(message: "control:start" | "control:end" | "control:completion-ack" | "control:receiver-ready" | "control:cancel" | "control:failure" | "binary"): boolean;
}
export interface TransferDataChannelPort {
  readonly limit: number | null | undefined;
  subscribe(listener: (message: DataChannelTransportMessage) => void): () => void;
  sendControl(message: TransferControlMessage, signal: AbortSignal): Promise<DataChannelTransportResult>;
  sendFrame(frame: { sessionId: string; transferId: string; sequence: number; offset: bigint; payload: Uint8Array }, signal: AbortSignal): Promise<DataChannelTransportResult>;
}
interface MessageSubscription {
  readonly port: TransferDataChannelPort;
  readonly generation: number;
  readonly sessionId: string;
  readonly participantId: string;
  readonly peerGeneration: number | null;
  unsubscribe: (() => void) | null;
}
export interface TransferCoordinatorOptions {
  useCredential<T>(sessionId: string, participantId: string, action: (credential: string) => Promise<T>): Promise<T | null>;
  getSession(): TransferSessionBinding | null;
  onSessionRevision(revision: number): void;
  onAuthorization?(authorization: TransferAuthorizationCapability | null): void;
  getDataChannel?(): TransferDataChannelPort | null;
  completedFiles?: CompletedFileOwner;
}
type StartControl = Extract<TransferControlMessage, { type: "start" }>;
interface RetainedStart { readonly binding: TransferSessionBinding; readonly message: StartControl; readonly deadlineAt: number; readonly timer: ReturnType<typeof setTimeout>; }
interface PendingReadiness { readonly transferId: string; readonly generation: number; readonly deadlineAt: number; startSent: boolean; settled: boolean; resolve(value: boolean): void; timer: ReturnType<typeof setTimeout>; abort(): void; }
const RECEIVER_READINESS_DEADLINE_MS = 15_000;
const PROGRESS_MIN_INTERVAL_MS = 5_000;
const VISUAL_PROGRESS_MIN_INTERVAL_MS = 100;
const PROGRESS_COOLDOWN_FALLBACK_MS = 60_000;
const TRANSFER_INACTIVITY_MS = 60_000;
const PROGRESS_REQUEST_DEADLINE_MS = 10_000;
const PROGRESS_BUDGET_RETENTION_MS = 2 * 60 * 60 * 1_000;
const MAX_PROGRESS_BUDGETS = 2_048;
const MAX_PROGRESS_BUDGET_WAITERS = 16;
interface ParticipantProgressBudget { lastDispatchAt: number | null; lastConfirmedDispatchAt: number | null; inactivityTransferId: string | null; attemptedTransferId: string | null; attemptedBytes: number; cooldownUntil: number; inFlight: boolean; waiters: Set<() => void>; expiresAt: number; }
const participantProgressBudgets = new Map<string, ParticipantProgressBudget>();

function progressBudgetFor(binding: TransferSessionBinding, now: number): ParticipantProgressBudget | null {
  for (const [key, value] of participantProgressBudgets) if (value.expiresAt <= now && !value.inFlight && value.waiters.size === 0) participantProgressBudgets.delete(key);
  const key = `${binding.generation}:${binding.session.sessionId}:${binding.session.participantId}`;
  const existing = participantProgressBudgets.get(key);
  if (existing) { existing.expiresAt = now + PROGRESS_BUDGET_RETENTION_MS; return existing; }
  if (participantProgressBudgets.size >= MAX_PROGRESS_BUDGETS) return null;
  const created: ParticipantProgressBudget = { lastDispatchAt: null, lastConfirmedDispatchAt: null, inactivityTransferId: null, attemptedTransferId: null, attemptedBytes: 0, cooldownUntil: 0, inFlight: false, waiters: new Set(), expiresAt: now + PROGRESS_BUDGET_RETENTION_MS };
  participantProgressBudgets.set(key, created);
  return created;
}

/** Owns caller-scoped transfer cursors and one private selected File; notifications only trigger REST reads. */
export class TransferCoordinator {
  private stateValue: TransferState = createInitialTransferState();
  private readonly listeners = new Set<TransferListener>();
  private options: TransferCoordinatorOptions | null = null;
  private file: File | null = null;
  private fileTransferId: string | null = null;
  private textDraft: { readonly kind: "Text" | "Link"; readonly value: string; readonly blob: Blob; readonly utf16CodeUnits: number; readonly utf8PayloadBytes: number } | null = null;
  private textTransfer: { readonly kind: "Text" | "Link"; readonly value: string; readonly blob: Blob; readonly transferId: string; readonly generation: number } | null = null;
  private activeController: AbortController | null = null;
  private reconcileController: AbortController | null = null;
  private mutationActive = false;
  private mutationCompletion: Promise<void> | null = null;
  private completeMutation: (() => void) | null = null;
  private reconcileActive = false;
  private reconcilePending = false;
  private reconcileCompletion: Promise<void> | null = null;
  private completeReconciliation: (() => void) | null = null;
  private disposed = false;
  private authorizationKey: string | null = null;
  private latestNotificationRevision = -1;
  private staleRevisionRetry = -1;
  private sender: FileSender | null = null;
  private receiver: FileReceiver | null = null;
  private messageSubscription: MessageSubscription | null = null;
  private engineTransferId: string | null = null;
  private completedOwner: CompletedFileOwner | null = new CompletedFileOwner();
  private incomingReservation: { readonly token: ReservationToken; readonly sessionId: string; readonly transferId: string; readonly generation: number } | null = null;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private visualProgressTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingVisualProgress: LocalTransferProgress | null = null;
  private lastVisualProgressAt = Number.NEGATIVE_INFINITY;
  private pendingProgress: { readonly bytes: number; readonly transferId: string; readonly generation: number } | null = null;
  private progressWaiter: { readonly bytes: number; readonly transferId: string; readonly generation: number; resolve(value: boolean): void } | null = null;
  private progressBudgetWake: { readonly budget: ParticipantProgressBudget; readonly wake: () => void } | null = null;
  private senderExpectedChunks: number | null = null;
  private senderAcknowledgementObserved = false;
  private engineOperationController: AbortController | null = null;
  private completionAckController: AbortController | null = null;
  private boundPeerGeneration: number | null = null;
  private engineMutationTask: Promise<boolean> | null = null;
  private cancellationRequested = false;
  private cancellationIntent: PendingCancellation | null = null;
  private diagnosticFlow: number | null = null;
  private lastDiagnosticProgressBucket = -1;
  private locallyStoppedTransferKey: string | null = null;
  private earlyStartReconciledTransferId: string | null = null;
  private retainedStart: RetainedStart | null = null;
  private currentStartMessage: StartControl | null = null;
  private readiness: PendingReadiness | null = null;
  private pendingNotificationRevision: number | null = null;
  private scheduledNotificationRevision = -1;
  private reconcilePendingForeground = false;

  setOptions(options: TransferCoordinatorOptions): void { this.options = options; }
  getSnapshot = (): TransferState => this.stateValue;
  get isQuiescent(): boolean { return !this.mutationActive && !this.reconcileActive && this.cancellationIntent === null && !this.disposed; }
  subscribe = (listener: TransferListener): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  /** Immediately revokes local DataChannel work without disposing a retained WebRTC peer. */
  interruptTransport(): void {
    const binding = this.currentBinding();
    if (!binding) return;
    this.dispatch({ type: "localReady", generation: binding.generation, ready: false });
    this.stopEngines();
    this.revokeAuthorization();
  }

  bind(options: { reconcile?: boolean } = {}): void {
    const binding = this.options?.getSession() ?? null;
    if (!binding || binding.session.status !== "Connected" || binding.session.permission !== "Approved") { this.reset(); return; }
    const { generation, session, localTransportReady } = binding;
    if (this.stateValue.generation !== generation || this.stateValue.sessionId !== session.sessionId || this.stateValue.participantId !== session.participantId) {
      this.reset(false);
      this.boundPeerGeneration = binding.peerGeneration;
      this.stateValue = transferReducer(this.stateValue, { type: "bind", generation, sessionId: session.sessionId, participantId: session.participantId, localTransportReady });
      this.notify();
    } else {
      const peerOwnershipChanged = this.boundPeerGeneration !== binding.peerGeneration;
      this.boundPeerGeneration = binding.peerGeneration;
      this.dispatch({ type: "localReady", generation, ready: localTransportReady });
      if (!localTransportReady || peerOwnershipChanged) { this.stopEngines(); this.revokeAuthorization(); }
    }
    this.completedOwner = this.options?.completedFiles ?? this.completedOwner;
    this.ensureMessageSubscription();
    if (options.reconcile !== false) void this.reconcileCurrent();
  }

  selectFile(file: File | null): boolean {
    const binding = this.currentBinding(); if (!binding) return false;
    if (this.mutationActive || hasActiveTransfer(this.stateValue.snapshot)) return false;
    this.textDraft = null;
    if (file === null) { this.file = null; this.fileTransferId = null; this.dispatch({ type: "selected", generation: binding.generation, file: null }); return true; }
    if (!isValidFileName(file.name) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 104_857_600) {
      this.file = null; this.fileTransferId = null;
      this.dispatch({ type: "selected", generation: binding.generation, file: null });
      this.dispatch({ type: "failed", generation: binding.generation, message: "Choose a file with a supported name and size up to 100 MiB." }); return false;
    }
    const mime = file.type.length === 0 ? null : /^[\x20-\x7e]{1,127}$/u.test(file.type) ? file.type : null;
    if (file.type.length > 0 && mime === null) {
      this.file = null; this.fileTransferId = null;
      this.dispatch({ type: "selected", generation: binding.generation, file: null });
      this.dispatch({ type: "failed", generation: binding.generation, message: "The selected file has unsupported metadata." }); return false;
    }
    this.file = file;
    this.dispatch({ type: "selected", generation: binding.generation, file: { name: file.name.normalize("NFC"), size: file.size, mimeHint: mime } });
    return true;
  }

  selectText(kind: "Text" | "Link", value: string): boolean {
    const binding = this.currentBinding();
    if (!binding || this.mutationActive || hasActiveTransfer(this.stateValue.snapshot)) return false;
    const validated = kind === "Text" ? validateTextContent(value) : validateLinkContent(value);
    if (!validated.valid) {
      this.textDraft = null;
      this.dispatch({ type: "selectedText", generation: binding.generation, content: null });
      this.dispatch({ type: "failed", generation: binding.generation,
        message: validated.reason === "too_long" ? "Content exceeds the allowed size." : validated.reason === "malformed_unicode" ? "Content contains invalid Unicode." : kind === "Link" ? "Enter a valid absolute HTTP or HTTPS URL." : "Content could not be validated." });
      return false;
    }
    const content = validated.content;
    this.file = null; this.fileTransferId = null;
    const payloadBuffer = new ArrayBuffer(content.utf8.byteLength); new Uint8Array(payloadBuffer).set(content.utf8);
    this.textDraft = { kind, value: content.value, blob: new Blob([payloadBuffer]), utf16CodeUnits: content.utf16CodeUnits, utf8PayloadBytes: content.utf8.byteLength };
    this.dispatch({ type: "selected", generation: binding.generation, file: null });
    this.dispatch({ type: "selectedText", generation: binding.generation, content: { kind, utf16CodeUnits: content.utf16CodeUnits, utf8PayloadBytes: content.utf8.byteLength } });
    return true;
  }

  async requestTransfer(): Promise<boolean> {
    const binding = this.currentBinding();
    const view = this.stateValue;
    const selected = view.selectedFile;
    const text = view.selectedText ? this.textDraft : null;
    this.diagnosticFlow = createDiagnosticFlow();
    this.lastDiagnosticProgressBucket = -1;
    const guardReason = !binding ? "no_session" : ((!selected || !this.file) && (!view.selectedText || !text)) ? "content_invalid" :
      !this.isTransportReady(binding) || !binding.localTransportReady ? "transport_not_ready" : !binding.controlPlaneReady ? "signalr_unavailable" :
        this.mutationActive ? "mutation_active" : view.admissionSequence === null || view.sessionRevision === null ? "admission_cursor_missing" :
          hasActiveTransfer(view.snapshot) ? "transfer_contention" : null;
    if (guardReason) {
      recordDiagnosticEvent("admission_guard_evaluated", { result: "rejected", reason: guardReason }, this.diagnosticFlow);
      return false;
    }
    if (!binding || ((!selected || !this.file) && (!view.selectedText || !text)) || !this.isTransportReady(binding) || !binding.localTransportReady ||
        !binding.controlPlaneReady || this.mutationActive ||
        view.admissionSequence === null || view.sessionRevision === null || hasActiveTransfer(view.snapshot)) return false;
    recordDiagnosticEvent("admission_guard_evaluated", { result: "accepted" }, this.diagnosticFlow);
    recordDiagnosticEvent("transfer_requested", { transferKind: selected ? "File" : text?.kind ?? null, direction: "sender" }, this.diagnosticFlow);
    const file = this.file;
    const kind = selected ? "File" : text!.kind;
    const request: CreateTransferRequest = { operationId: crypto.randomUUID(), admissionSequence: view.admissionSequence,
      expectedSessionRevision: Math.max(binding.session.revision, view.sessionRevision), kind,
      declaredBytes: selected?.size ?? text!.utf8PayloadBytes,
      ...(selected ? { fileName: selected.name, ...(selected.mimeHint ? { mimeHint: selected.mimeHint } : {}) } :
        { utf16CodeUnits: text!.utf16CodeUnits, utf8PayloadBytes: text!.utf8PayloadBytes }) };
    return this.mutate("admission", binding, async (credential, signal) => {
      const result = await transferApi.create(binding.session.sessionId, credential, request, this.diagnosticOptions(signal, "admission"));
      if (selected && result.transfer.senderParticipantId === binding.session.participantId && metadataMatches(result.transfer, selected) && this.file === file) {
        this.file = file; this.fileTransferId = result.transfer.transferId;
      } else if (text && result.transfer.senderParticipantId === binding.session.participantId && result.transfer.metadata.kind === text.kind &&
          result.transfer.metadata.declaredBytes === text.utf8PayloadBytes && result.transfer.metadata.utf16CodeUnits === text.utf16CodeUnits && this.textDraft === text) {
        this.textTransfer = { ...text, transferId: result.transfer.transferId, generation: binding.generation };
      } else { this.file = null; this.fileTransferId = null; this.textTransfer = null; }
      return result;
    });
  }

  /** File-only admission entry used by the sequential queue; it reports identity only from this POST's response. */
  async requestFileTransferWithIdentity(file: File, expected: FileQueueBinding): Promise<QueueFileAdmissionResult> {
    const binding = this.currentBinding();
    this.diagnosticFlow = createDiagnosticFlow();
    this.lastDiagnosticProgressBucket = -1;
    if (!binding || !sameQueueBinding(binding, expected)) {
      recordDiagnosticEvent("admission_guard_evaluated", { result: "rejected", reason: "owner_changed" }, this.diagnosticFlow);
      return { kind: "stale" };
    }
    const view = this.stateValue;
    if (!this.isTransportReady(binding) || !binding.localTransportReady || !binding.controlPlaneReady ||
        view.mutation !== "none" || this.mutationActive || this.reconcileActive ||
        view.admissionSequence === null || view.sessionRevision === null) {
      const reason = !this.isTransportReady(binding) || !binding.localTransportReady ? "transport_not_ready" : !binding.controlPlaneReady ? "signalr_unavailable" :
        view.admissionSequence === null || view.sessionRevision === null ? "admission_cursor_missing" : "mutation_active";
      recordDiagnosticEvent("admission_guard_evaluated", { result: "rejected", reason }, this.diagnosticFlow);
      return { kind: "not-admitted", reason: "guarded" };
    }
    if (hasActiveTransfer(view.snapshot)) {
      recordDiagnosticEvent("admission_guard_evaluated", { result: "rejected", reason: "transfer_contention" }, this.diagnosticFlow);
      return { kind: "not-admitted", reason: "contention" };
    }
    if (!this.selectFile(file)) {
      recordDiagnosticEvent("admission_guard_evaluated", { result: "rejected", reason: "content_invalid" }, this.diagnosticFlow);
      return { kind: "not-admitted", reason: "guarded" };
    }
    recordDiagnosticEvent("admission_guard_evaluated", { result: "accepted" }, this.diagnosticFlow);
    const selected = this.stateValue.selectedFile;
    if (!selected || this.file !== file) return { kind: "not-admitted", reason: "guarded" };
    recordDiagnosticEvent("transfer_requested", { transferKind: "File", direction: "sender" }, this.diagnosticFlow);
    const operationId = crypto.randomUUID();
    const admissionSequence = view.admissionSequence;
    const expectedSessionRevision = Math.max(binding.session.revision, view.sessionRevision);
    const request: CreateTransferRequest = { operationId, admissionSequence, expectedSessionRevision, kind: "File", declaredBytes: selected.size,
      fileName: selected.name, ...(selected.mimeHint ? { mimeHint: selected.mimeHint } : {}) };
    let invoked = false;
    let response: TransferMutationResult | null = null;
    let failure: unknown;
    await this.mutate("admission", binding, async (credential, signal) => {
      invoked = true;
      recordDiagnosticEvent("admission_request_started", { transferKind: "File" }, this.diagnosticFlow);
      const result = await transferApi.create(binding.session.sessionId, credential, request, this.diagnosticOptions(signal, "admission"));
      const admitted = result.transfer;
      if (this.isCurrent(binding) && this.file === file && admitted.sessionId === binding.session.sessionId &&
          admitted.senderParticipantId === binding.session.participantId && metadataMatches(admitted, selected)) {
        this.file = file;
        this.fileTransferId = admitted.transferId;
      }
      return result;
    }, undefined, { onResponse: (result) => { response = result; }, onFailure: (error) => { failure = error; } });
    if (!this.isCurrent(binding)) return { kind: "stale" };
    if (response) {
      const admitted = response as TransferMutationResult;
      const snapshot = admitted.transfer;
      if (snapshot.sessionId !== binding.session.sessionId || snapshot.senderParticipantId !== binding.session.participantId ||
          !metadataMatches(snapshot, selected)) return { kind: "uncertain", operationId, reason: "unexpected-admission-result" };
      return { kind: "admitted", sessionId: binding.session.sessionId, participantId: binding.session.participantId,
        generation: binding.generation, operationId, admissionSequence, expectedSessionRevision,
        transferId: snapshot.transferId, transferRevision: snapshot.transferRevision };
    }
    if (!invoked) return { kind: "not-admitted", reason: "guarded" };
    if (failure instanceof SessionApiError) {
      if (failure.kind === "rate_limited") return { kind: "not-admitted", reason: "rate-limited" };
      if (failure.code === "stale_admission_sequence" || failure.code === "stale_transfer_revision") return { kind: "not-admitted", reason: "stale-revision" };
      if (failure.code === "transfer_busy" || failure.code === "transfer_conflict") return { kind: "not-admitted", reason: "contention" };
      if (["invalid_request", "authentication_or_authorization", "session_unavailable", "state_conflict"].includes(failure.kind))
        return { kind: "not-admitted", reason: "rejected" };
    }
    return { kind: "uncertain", operationId, reason: "unresolved-response" };
  }

  /** Reads only the exact transfer ID through the coordinator's credential and reconciliation boundary. */
  async reconcileQueueTransfer(transferId: string, expected: FileQueueBinding): Promise<ExactTransferReadResult> {
    const binding = this.currentBinding();
    if (!binding || !sameQueueBinding(binding, expected) || !transferId) return { kind: "stale" };
    if (this.mutationActive || this.reconcileActive || this.cancellationIntent) return { kind: "busy" };
    const options = this.options;
    if (!options) return { kind: "stale" };
    this.reconcileActive = true;
    this.beginReconciliation();
    const controller = new AbortController();
    this.reconcileController = controller;
    try {
      const result = await options.useCredential(binding.session.sessionId, binding.session.participantId,
        (credential) => transferApi.read(binding.session.sessionId, transferId, credential, this.diagnosticOptions(controller.signal, "read")));
      if (!result || controller.signal.aborted || !this.isCurrent(binding)) return { kind: "stale" };
      const snapshot = result.transfer;
      if (!snapshot || snapshot.sessionId !== binding.session.sessionId || snapshot.transferId !== transferId) return { kind: "unavailable" };
      this.apply(result, false, true);
      return { kind: "snapshot", snapshot };
    } catch {
      if (!this.isCurrent(binding)) return { kind: "stale" };
      return { kind: "unavailable" };
    } finally {
      if (this.reconcileController === controller) {
        this.reconcileController = null;
        this.reconcileActive = false;
        this.schedulePendingReconciliation();
        this.scheduleProgressDispatch();
        this.endReconciliation();
        this.notify();
      }
    }
  }

  accept(): Promise<boolean> { return this.decide("Accept"); }
  reject(): Promise<boolean> { return this.decide("Reject"); }
  private async decide(decision: "Accept" | "Reject"): Promise<boolean> {
    const binding = this.currentBinding(); const transfer = this.stateValue.snapshot;
    if (!binding || !transfer || transfer.receiverParticipantId !== binding.session.participantId || transfer.status !== "Requested" ||
        Date.parse(transfer.consentDeadline) <= Date.now() || this.stateValue.operationSequence === null) return false;
    const transport = binding.session.transport;
    const currentTransportBinding: TransferBinding | null = decision === "Accept" && binding.localTransportReady && binding.controlPlaneReady &&
      transport !== null && transport !== undefined && this.isTransportReady(binding) &&
      typeof transport.negotiationEpoch === "string" && typeof transport.readinessGeneration === "string" ? {
        expectedNegotiationEpoch: transport.negotiationEpoch, expectedReadinessGeneration: transport.readinessGeneration,
      } : null;
    if (decision === "Accept" && !currentTransportBinding) return false;
    const flow = createDiagnosticFlow();
    if (decision === "Accept") recordDiagnosticEvent("receiver_accept_started", { transferKind: transfer.metadata.kind, direction: "receiver" }, flow);
    if (decision === "Accept") {
      if (this.incomingReservation?.transferId === transfer.transferId && this.incomingReservation.generation === binding.generation) return false;
      const reservation = transfer.metadata.kind === "File"
        ? transfer.metadata.fileName ? this.completedOwner?.reserve(binding.session.sessionId, transfer.transferId, transfer.metadata.declaredBytes, transfer.metadata.fileName) ?? null : null
        : transfer.metadata.utf16CodeUnits !== null ? this.completedOwner?.reserveTextLink(binding.session.sessionId, transfer.transferId, transfer.metadata.kind,
          transfer.metadata.declaredBytes, transfer.metadata.utf16CodeUnits) ?? null : null;
      if (!reservation) return false;
      this.incomingReservation = { token: reservation, sessionId: binding.session.sessionId, transferId: transfer.transferId, generation: binding.generation };
    }
    const request: TransferDecisionRequest = decision === "Accept"
      ? { operationId: crypto.randomUUID(), operationSequence: this.stateValue.operationSequence, expectedRevision: transfer.transferRevision,
        decision, ...currentTransportBinding! }
      : { operationId: crypto.randomUUID(), operationSequence: this.stateValue.operationSequence, expectedRevision: transfer.transferRevision, decision };
    const succeeded = await this.mutate(decision === "Accept" ? "accept" : "reject", binding, async (credential, signal) =>
      transferApi.decide(binding.session.sessionId, transfer.transferId, credential, request, this.diagnosticOptions(signal, "decision")), transfer.transferId);
    if (decision === "Accept" && succeeded) recordDiagnosticEvent("authoritative_acceptance_confirmed", { transferKind: transfer.metadata.kind, direction: "receiver" }, flow);
    if (decision === "Reject") this.completedOwner?.releaseReservations(binding.session.sessionId, transfer.transferId);
    if (!succeeded && decision === "Accept" && this.stateValue.snapshot?.transferId === transfer.transferId &&
        (this.stateValue.snapshot.status === "Rejected" || this.stateValue.snapshot.status === "Cancelled" || this.stateValue.snapshot.status === "Failed")) this.releaseIncomingReservation();
    return succeeded;
  }

  private releaseIncomingReservation(): void {
    const reservation = this.incomingReservation;
    if (!reservation) return;
    this.completedOwner?.releaseReservation(reservation.token);
    this.incomingReservation = null;
  }

  private reconcileIncomingReservation(snapshot: TransferSnapshot | null, generation: number): void {
    const reservation = this.incomingReservation;
    if (reservation && (reservation.generation !== generation || !snapshot || snapshot.sessionId !== reservation.sessionId ||
        snapshot.transferId !== reservation.transferId || isTerminal(snapshot.status) || snapshot.status === "Requested")) this.releaseIncomingReservation();
  }

  private settleFinalProgressFromSnapshot(snapshot: TransferSnapshot | null, binding: TransferSessionBinding): void {
    const waiter = this.progressWaiter;
    if (!waiter) return;
    const ownsSnapshot = !!snapshot && snapshot.sessionId === binding.session.sessionId && snapshot.receiverParticipantId === binding.session.participantId &&
      binding.session.permission === "Approved" && this.isCurrent(binding);
    if (waiter.generation !== binding.generation || !ownsSnapshot || snapshot?.transferId !== waiter.transferId ||
        !["Transferring", "Verifying", "Completed"].includes(snapshot.status)) {
      if (waiter.generation !== binding.generation || !snapshot || snapshot.transferId !== waiter.transferId || isTerminal(snapshot.status)) this.settleProgressWaiter(false);
      return;
    }
    if (snapshot.receivedBytes >= waiter.bytes) this.settleProgressWaiter(true);
  }

  cancel(): Promise<boolean> {
    const binding = this.currentBinding(); const transfer = this.stateValue.snapshot;
    if (!binding || !transfer || !isNonterminal(transfer) ||
        (transfer.senderParticipantId !== binding.session.participantId && transfer.receiverParticipantId !== binding.session.participantId)) return Promise.resolve(false);
    const key = transferOwnershipKey(binding, transfer.transferId);
    if (this.cancellationIntent?.key === key) return this.cancellationIntent.promise;

    this.cancellationRequested = true;
    this.locallyStoppedTransferKey = key;
    this.dispatch({ type: "mutation", generation: binding.generation, mutation: "cancel" });
    this.trySendCancellationControl(binding, transfer.transferId);
    this.stopLocalTransferWork(binding, transfer.transferId);

    const promise = this.performCancellation(binding, transfer.transferId, key);
    this.cancellationIntent = { key, promise };
    return promise;
  }

  private async performCancellation(binding: TransferSessionBinding, transferId: string, key: string): Promise<boolean> {
    try {
      if (this.mutationActive) {
        this.engineOperationController?.abort();
        this.activeController?.abort();
        await this.waitForMutation();
      }
      await this.waitForReconciliation();
      if (!this.isCurrent(binding) || this.stateValue.snapshot?.transferId !== transferId) return false;

      const readApplied = await this.reconcileTransfer(transferId, true);
      await this.waitForReconciliation();
      if (!this.isCurrent(binding)) return false;
      if (!readApplied) {
        this.reportCancellationUnconfirmed(binding);
        return false;
      }
      const current = this.stateValue.snapshot;
      if (!current || current.transferId !== transferId) {
        this.reportCancellationUnconfirmed(binding);
        return false;
      }
      if (isTerminal(current.status)) return current.status === "Cancelled";
      const sequence = this.stateValue.operationSequence;
      if (sequence === null || !Number.isSafeInteger(sequence) || sequence < 1) {
        this.reportCancellationUnconfirmed(binding);
        return false;
      }

      const submitted = await this.mutate("cancel", binding, async (credential, signal) => transferApi.cancel(binding.session.sessionId,
        transferId, credential, { operationId: crypto.randomUUID(), operationSequence: sequence, expectedRevision: current.transferRevision }, this.diagnosticOptions(signal, "cancel")), transferId);
      if (submitted) return true;
      await this.waitForMutation();
      await this.waitForReconciliation();
      const reconciled = await this.reconcileTransfer(transferId, true);
      await this.waitForReconciliation();
      const afterCancel = this.stateValue.snapshot;
      if (afterCancel?.transferId === transferId && afterCancel.status === "Cancelled") return true;
      if (reconciled && afterCancel && isNonterminal(afterCancel) && this.isCurrent(binding))
        this.reportCancellationUnconfirmed(binding);
      else if (reconciled && this.isCurrent(binding) && (!afterCancel || afterCancel.transferId !== transferId))
        this.reportCancellationUnconfirmed(binding);
      return false;
    } finally {
      if (this.cancellationIntent?.key === key) {
        this.cancellationIntent = null;
        this.cancellationRequested = false;
      }
      if (this.isCurrent(binding) && this.stateValue.snapshot?.transferId === transferId && !isNonterminal(this.stateValue.snapshot))
        this.dispatch({ type: "mutation", generation: binding.generation, mutation: "none" });
      else if (this.isCurrent(binding) && this.stateValue.snapshot?.transferId === transferId && this.stateValue.mutation === "cancel")
        this.dispatch({ type: "mutation", generation: binding.generation, mutation: "none" });
      this.schedulePendingReconciliation();
      this.notify();
    }
  }

  private trySendCancellationControl(binding: TransferSessionBinding, transferId: string): void {
    const port = this.options?.getDataChannel?.();
    if (!port || !this.capabilityAllows("control:cancel")) return;
    const message: TransferControlMessage = { v: 1, type: "cancel", sessionId: binding.session.sessionId, transferId, reason: "user" };
    // The transport applies its existing identity, capability, size and 10-second
    // backpressure checks. Fire-and-forget keeps REST cancellation immediate.
    void port.sendControl(message, new AbortController().signal).then(() => undefined, () => undefined);
  }

  private stopLocalTransferWork(binding: TransferSessionBinding, transferId: string): void {
    this.stopEngines(false);
    this.clearPendingProgress();
    this.releaseIncomingReservation();
    this.engineOperationController?.abort();
    this.activeController?.abort();
    if (this.fileTransferId === transferId) { this.file = null; this.fileTransferId = null; }
    if (this.textTransfer?.transferId === transferId) this.textTransfer = null;
    if (this.textDraft) this.textDraft = null;
    this.dispatch({ type: "localProgress", generation: binding.generation, sessionId: binding.session.sessionId,
      transferId, role: this.stateValue.snapshot?.senderParticipantId === binding.session.participantId ? "sender" : "receiver", progress: null });
  }

  private reportCancellationUnconfirmed(binding: TransferSessionBinding): void {
    if (!this.isCurrent(binding) || (this.stateValue.snapshot && !isNonterminal(this.stateValue.snapshot))) return;
    this.dispatch({ type: "failed", generation: binding.generation,
      message: "Cancellation could not be confirmed. Refresh transfer status before continuing." });
  }

  async reconcileCurrent(preserveError = false, userInitiated = false): Promise<void> {
    if (this.disposed) return;
    if (this.cancellationIntent) { this.reconcilePending = true; this.reconcilePendingForeground ||= userInitiated; return; }
    if (this.reconcileActive) { this.reconcilePending = true; this.reconcilePendingForeground ||= userInitiated; return; }
    if (this.mutationActive) { this.reconcilePending = true; this.reconcilePendingForeground ||= userInitiated; return; }
    const binding = this.currentBinding(); if (!binding || !this.options) return;
    this.reconcileActive = true;
    this.beginReconciliation();
    const controller = new AbortController();
    this.reconcileController = controller;
    if (userInitiated) this.dispatch({ type: "reconciling", generation: binding.generation, value: true });
    try {
      const result = await this.options.useCredential(binding.session.sessionId, binding.session.participantId,
        (secret) => transferApi.current(binding.session.sessionId, secret, this.diagnosticOptions(controller.signal, "current")));
      if (result && !controller.signal.aborted && this.isCurrent(binding)) this.apply(result, false, preserveError);
    } catch (error) { if (this.isCurrent(binding)) this.dispatch({ type: "failed", generation: binding.generation, message: safeMessage(transferErrorCategory(error), error), retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null, diagnostic: diagnosticFor("current-transfer", error) }); }
    finally {
      if (this.reconcileController === controller) {
        this.reconcileController = null; this.reconcileActive = false;
        if (userInitiated && this.isCurrent(binding)) this.dispatch({ type: "reconciling", generation: binding.generation, value: false });
        this.schedulePendingReconciliation();
        this.scheduleProgressDispatch();
        this.endReconciliation();
        this.notify();
      }
    }
  }

  onNotification(sessionRevision: number, transferId: string, lifecycleRevision = true): void {
    const current = this.stateValue.snapshot;
    if (current?.transferId === transferId && sessionRevision <= current.sessionRevision) return;
    if (sessionRevision <= (this.stateValue.sessionRevision ?? -1) || sessionRevision <= this.latestNotificationRevision) return;
    recordDiagnosticEvent("transfer_notification_received", { transferStatus: current?.status ?? "unknown", result: lifecycleRevision ? "accepted" : "started" }, this.diagnosticFlow);
    this.staleRevisionRetry = -1;
    this.latestNotificationRevision = sessionRevision;
    this.pendingNotificationRevision = sessionRevision;
    if (lifecycleRevision) this.options?.onSessionRevision(sessionRevision);
    if (this.cancellationIntent) { this.reconcilePending = true; return; }
    if (this.reconcileActive || this.mutationActive) return;
    void this.reconcileCurrent();
  }

  async reconcileTransfer(transferId: string, preserveError = false, userInitiated = false): Promise<boolean> {
    if (this.disposed || this.mutationActive || this.reconcileActive) { this.reconcilePending = true; this.reconcilePendingForeground ||= userInitiated; return false; }
    const binding = this.currentBinding(); const options = this.options;
    if (!binding || !options) return false;
    this.reconcileActive = true;
    this.beginReconciliation();
    const controller = new AbortController(); this.reconcileController = controller;
    let applied = false;
    if (userInitiated) this.dispatch({ type: "reconciling", generation: binding.generation, value: true });
    try {
      let result: TransferReconciliation;
      try {
        const exact = await options.useCredential(binding.session.sessionId, binding.session.participantId,
          (secret) => transferApi.read(binding.session.sessionId, transferId, secret, this.diagnosticOptions(controller.signal, "read")));
        if (!exact) return false;
        result = exact;
      } catch (error) {
        if (!(error instanceof SessionApiError) || error.status !== 404) throw error;
        const current = await options.useCredential(binding.session.sessionId, binding.session.participantId,
          (secret) => transferApi.current(binding.session.sessionId, secret, this.diagnosticOptions(controller.signal, "current")));
        if (!current) return false;
        result = current;
      }
      if (!controller.signal.aborted && this.isCurrent(binding)) applied = this.apply(result, false, preserveError);
    } catch (error) {
      if (this.isCurrent(binding)) this.dispatch({ type: "failed", generation: binding.generation, message: safeMessage(transferErrorCategory(error), error), retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null, diagnostic: diagnosticFor("transfer-read", error) });
    } finally {
      if (this.reconcileController === controller) {
        this.reconcileController = null; this.reconcileActive = false;
        if (userInitiated && this.isCurrent(binding)) this.dispatch({ type: "reconciling", generation: binding.generation, value: false });
        this.schedulePendingReconciliation();
        this.scheduleProgressDispatch();
        this.endReconciliation();
      }
    }
    return applied;
  }

  dispose(): void { this.reset(); this.disposed = true; }
  reset(markDisposed = false): void {
    const previous = this.stateValue.snapshot;
    if (previous && this.completedOwner?.getSnapshot().items.some((item) => item.sessionId === previous.sessionId && item.transferId === previous.transferId && item.backendStatus === "Pending")) {
      this.completedOwner.setBackendStatus(previous.sessionId, previous.transferId, previous.status === "Completed" ? "Completed" : previous.status === "Failed" ? "Failed" : "Unconfirmed");
    }
    this.activeController?.abort(); this.activeController = null; this.reconcileController?.abort(); this.reconcileController = null;
    this.finishMutation();
    this.endReconciliation();
    this.stopEngines(); this.engineOperationController?.abort(); this.engineOperationController = null; this.clearMessageSubscription();
    this.clearPendingProgress();
    this.releaseIncomingReservation();
    this.file = null; this.fileTransferId = null; this.textDraft = null; this.textTransfer = null; this.mutationActive = false; this.reconcileActive = false; this.latestNotificationRevision = -1; this.staleRevisionRetry = -1;
    this.reconcileActive = false; this.reconcilePending = false; this.reconcilePendingForeground = false; this.pendingNotificationRevision = null; this.scheduledNotificationRevision = -1;
    this.cancellationRequested = false; this.cancellationIntent = null; this.locallyStoppedTransferKey = null;
    this.boundPeerGeneration = null;
    this.mutationCompletion = null; this.completeMutation = null; this.engineMutationTask = null;
    this.clearRetainedStart(); this.clearReadiness(); this.currentStartMessage = null; this.revokeAuthorization();
    const generation = this.options?.getSession()?.generation ?? this.stateValue.generation + 1;
    this.stateValue = transferReducer(this.stateValue, { type: "reset", generation }); this.notify();
    if (!markDisposed) this.disposed = false;
  }

  private async mutate(kind: "admission" | "accept" | "reject" | "cancel", binding: TransferSessionBinding,
    action: (credential: string, signal: AbortSignal) => Promise<TransferMutationResult>, transferId?: string,
    admissionObserver?: AdmissionMutationObserver): Promise<boolean> {
    const options = this.options;
    if (!options || !this.beginMutation()) return false;
    const controller = new AbortController(); this.activeController = controller;
    this.dispatch({ type: "mutation", generation: binding.generation, mutation: kind });
    try {
      const result = await options.useCredential(binding.session.sessionId, binding.session.participantId,
        (secret) => action(secret, controller.signal));
      if (result && kind === "admission") admissionObserver?.onResponse?.(result);
      if (!result || !this.isCurrent(binding)) return false;
      if (this.apply(result, true)) {
        if (kind === "admission") recordDiagnosticEvent("admission_result", { result: "accepted" }, this.diagnosticFlow);
        return true;
      }
      this.finishMutation();
      await (transferId ? this.reconcileTransfer(transferId, true) : this.reconcileCurrent(true));
      const current = this.stateValue.snapshot;
      if (!current || (transferId && current.transferId !== transferId)) return false;
      if (kind === "accept") return current.status !== "Requested";
      if (kind === "reject") return current.status === "Rejected";
      if (kind === "cancel") return current.status === "Cancelled";
      return current.transferId === result.transfer?.transferId;
    } catch (error) {
      if (kind === "admission") admissionObserver?.onFailure?.(error);
      recordDiagnosticEvent("admission_result", { result: "failed", errorCode: diagnosticErrorCode(error),
        httpStatus: error instanceof SessionApiError ? error.status : null }, this.diagnosticFlow);
      const cancellationOwnsOutcome = this.cancellationIntent?.key === (transferId ? transferOwnershipKey(binding, transferId) : "");
      if (this.isCurrent(binding) && !controller.signal.aborted && !cancellationOwnsOutcome) {
        const preserveConflict = !(error instanceof SessionApiError && (error.code === "stale_admission_sequence" || error.code === "stale_transfer_revision"));
        this.dispatch({ type: "failed", generation: binding.generation, message: safeMessage(transferErrorCategory(error), error), retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null, diagnostic: diagnosticFor(kind, error) });
        this.finishMutation();
        await (transferId ? this.reconcileTransfer(transferId, preserveConflict) : this.reconcileCurrent(preserveConflict));
      }
      return false;
    } finally {
      if (this.activeController === controller) {
        this.activeController = null; this.finishMutation();
        this.schedulePendingReconciliation();
        this.scheduleProgressDispatch();
        this.notify();
      }
    }
  }

  private apply(result: TransferReconciliation, mutation: boolean, preserveError = false): boolean {
    const binding = this.currentBinding(); if (!binding) return false;
    const previous = this.stateValue.snapshot;
    const responseRevision = result.sessionRevision ?? result.transfer?.sessionRevision ?? null;
    if (responseRevision !== null && this.stateValue.sessionRevision !== null && responseRevision < this.stateValue.sessionRevision) return false;
    if (this.latestNotificationRevision >= 0 && (result.sessionRevision === null || result.sessionRevision < this.latestNotificationRevision)) {
      if (this.staleRevisionRetry < this.latestNotificationRevision) {
        this.staleRevisionRetry = this.latestNotificationRevision;
        this.reconcilePending = true;
      } else this.pendingNotificationRevision = null;
      return false;
    }
    if (result.transfer && previous && result.transfer.sessionId === previous.sessionId && result.transfer.sessionRevision < previous.sessionRevision) return false;
    if (result.transfer && previous && result.transfer.transferId !== previous.transferId && isNonterminal(previous) && result.transfer.sessionRevision < previous.sessionRevision) return false;
    const prior = this.stateValue.snapshot;
    if (prior && result.transfer?.transferId !== prior.transferId && this.locallyStoppedTransferKey === transferOwnershipKey(binding, prior.transferId))
      this.locallyStoppedTransferKey = null;
    const retainCapability = !!this.authorizationKey && !!prior && !!result.transfer && prior.transferId === result.transfer.transferId &&
      prior.status !== "Requested" && !isTerminal(result.transfer.status) && this.currentBinding()?.localTransportReady === true;
    if (!retainCapability) this.revokeAuthorization();
    this.dispatch(mutation && result.transfer ? { type: "mutated", generation: binding.generation, result } :
      { type: "reconciled", generation: binding.generation, result, preserveError });
    const snapshot = this.stateValue.snapshot;
    if (!mutation) recordDiagnosticEvent("transfer_reconciled", { result: snapshot ? "success" : "unavailable",
      transferStatus: snapshot?.status ?? "unknown", transferKind: snapshot?.metadata.kind ?? null }, this.diagnosticFlow);
    if (snapshot && previous?.status !== snapshot.status) {
      const direction = snapshot.senderParticipantId === binding.session.participantId ? "sender" : "receiver";
      if (snapshot.status === "Accepted") recordDiagnosticEvent("authoritative_acceptance_confirmed", { transferKind: snapshot.metadata.kind, direction }, this.diagnosticFlow);
      if (["Completed", "Rejected", "Cancelled", "Failed"].includes(snapshot.status)) {
        recordDiagnosticEvent("transfer_terminal_settled", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction }, this.diagnosticFlow);
        recordDiagnosticEvent("queue_settled", { transferStatus: snapshot.status, result: snapshot.status === "Completed" ? "completed" : "failed" }, this.diagnosticFlow);
      }
    }
    if (snapshot && isNonterminal(snapshot) && this.cancellationIntent?.key === transferOwnershipKey(binding, snapshot.transferId))
      this.dispatch({ type: "mutation", generation: binding.generation, mutation: "cancel" });
    this.reconcileIncomingReservation(snapshot, binding.generation);
    if (this.textTransfer && (!snapshot || snapshot.transferId !== this.textTransfer.transferId || this.textTransfer.generation !== binding.generation)) this.textTransfer = null;
    if (snapshot && this.textDraft && (!this.textTransfer || this.textTransfer.transferId !== snapshot.transferId)) this.textDraft = null;
    if (snapshot && ["Accepted", "Transferring"].includes(snapshot.status) && snapshot.receiverParticipantId === binding.session.participantId &&
        !this.completedOwner?.hasRetainedTransfer(snapshot.sessionId, snapshot.transferId) &&
        !(this.incomingReservation?.sessionId === snapshot.sessionId && this.incomingReservation.transferId === snapshot.transferId && this.incomingReservation.generation === binding.generation)) {
      const token = snapshot.metadata.kind === "File" && snapshot.metadata.fileName
        ? this.completedOwner?.reserve(snapshot.sessionId, snapshot.transferId, snapshot.metadata.declaredBytes, snapshot.metadata.fileName) ?? null
        : snapshot.metadata.kind !== "File" && snapshot.metadata.utf16CodeUnits !== null
          ? this.completedOwner?.reserveTextLink(snapshot.sessionId, snapshot.transferId, snapshot.metadata.kind, snapshot.metadata.declaredBytes, snapshot.metadata.utf16CodeUnits) ?? null
          : null;
      if (token) this.incomingReservation = { token, sessionId: snapshot.sessionId, transferId: snapshot.transferId, generation: binding.generation };
    }
    this.settleFinalProgressFromSnapshot(snapshot, binding);
    if (snapshot && (snapshot.status === "Accepted" || snapshot.status === "Transferring")) {
      const now = monotonicNow(); const budget = progressBudgetFor(binding, now);
      if (budget && budget.inactivityTransferId !== snapshot.transferId) {
        const acceptedAt = snapshot.acceptedAt === null ? Number.NaN : Date.parse(snapshot.acceptedAt);
        const elapsedAtObservation = Number.isFinite(acceptedAt) ? Math.max(0, Date.now() - acceptedAt) : TRANSFER_INACTIVITY_MS;
        budget.inactivityTransferId = snapshot.transferId;
        budget.lastConfirmedDispatchAt = now - elapsedAtObservation;
      }
      if (budget && previous?.transferId === snapshot.transferId && snapshot.receivedBytes > previous.receivedBytes && budget.lastDispatchAt !== null) {
        budget.inactivityTransferId = snapshot.transferId;
        budget.lastConfirmedDispatchAt = budget.lastDispatchAt;
      }
    }
    if (responseRevision !== null && this.pendingNotificationRevision !== null && responseRevision >= this.pendingNotificationRevision)
      this.pendingNotificationRevision = null;
    if (!snapshot || snapshot.status !== "Requested" || snapshot.transferId !== this.earlyStartReconciledTransferId) this.earlyStartReconciledTransferId = null;
    if (!snapshot && previous) {
      this.stopEngines(); this.file = null; this.fileTransferId = null; this.textDraft = null; this.textTransfer = null;
      this.settlePriorPendingFile(previous);
    }
    if (snapshot && previous && snapshot.transferId !== previous.transferId) {
      this.stopEngines(); this.settlePriorPendingFile(previous);
    }
    const stoppedLocally = !!snapshot && this.locallyStoppedTransferKey === transferOwnershipKey(binding, snapshot.transferId);
    if (snapshot && ["Requested", "Accepted", "Transferring", "Verifying"].includes(snapshot.status) && binding.localTransportReady &&
        (snapshot.status === "Requested" || this.matchesReadyTransport(snapshot, binding)) && !stoppedLocally &&
        (snapshot.senderParticipantId === binding.session.participantId || snapshot.receiverParticipantId === binding.session.participantId)) {
      const role = snapshot.senderParticipantId === binding.session.participantId ? "sender" : "receiver";
      const authKey = String([binding.generation, binding.peerGeneration, snapshot.sessionId, snapshot.transferId, binding.session.participantId, role]);
      this.authorizationKey = authKey;
      const auth: TransferAuthorizationCapability = Object.freeze({
        sessionId: snapshot.sessionId, transferId: snapshot.transferId, generation: binding.generation,
        participantId: binding.session.participantId, role,
        allows: (message: Parameters<TransferAuthorizationCapability["allows"]>[0]) => this.authorizationKey === authKey && this.isCurrent(binding) &&
          this.currentBinding()?.localTransportReady === true && this.matchesReadyTransport(this.stateValue.snapshot, binding) &&
          (this.locallyStoppedTransferKey !== transferOwnershipKey(binding, snapshot.transferId) || message === "control:cancel") &&
          this.stateValue.snapshot?.transferId === snapshot.transferId && isMessageAllowed(this.stateValue.snapshot.status, role, message),
        isValid: () => this.authorizationKey === authKey && this.stateValue.snapshot?.transferId === snapshot.transferId &&
          ["Requested", "Accepted", "Transferring", "Verifying"].includes(this.stateValue.snapshot.status) && this.currentBinding()?.localTransportReady === true &&
          (this.stateValue.snapshot.status === "Requested" || this.matchesReadyTransport(this.stateValue.snapshot, binding)) && this.isCurrent(binding),
      });
      this.options?.onAuthorization?.(auth);
    }
    if (snapshot && snapshot.metadata.kind === "File" && snapshot.transferId !== this.fileTransferId) {
      this.file = null; this.fileTransferId = null;
    }
    if (snapshot && ["Completed", "Rejected", "Cancelled", "Failed"].includes(snapshot.status)) {
      if (this.locallyStoppedTransferKey === transferOwnershipKey(binding, snapshot.transferId)) this.locallyStoppedTransferKey = null;
      if (snapshot.status === "Failed" && snapshot.terminalReason === "transport_interrupted") {
        // Preserve the user's local source as a draft. A new explicit request is required; no transfer is replayed.
        this.fileTransferId = null;
        this.textTransfer = null;
      } else {
        this.file = null; this.fileTransferId = null; this.textDraft = null; this.textTransfer = null;
      }
      this.stopEngines();
    }
    if (snapshot && snapshot.status === "Completed") this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, "Completed");
    else if (snapshot?.status === "Failed") this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, "Failed");
    else if (snapshot && isTerminal(snapshot.status)) this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, "Unconfirmed");
    this.ensureMessageSubscription();
    if (snapshot?.status === "Accepted" && snapshot.senderParticipantId === binding.session.participantId && !stoppedLocally) void this.beginSender(snapshot, binding);
    if (snapshot?.status === "Verifying" && snapshot.senderParticipantId === binding.session.participantId && this.senderAcknowledgementObserved)
      void this.reportOutcome("Succeeded", undefined, true);
    if (snapshot && snapshot.status === "Transferring" && this.retainedStart?.message.transferId === snapshot.transferId)
      this.processRetainedStart(snapshot, binding);
    return true;
  }

  private currentBinding(): TransferSessionBinding | null {
    const binding = this.options?.getSession() ?? null;
    return binding && binding.session.status === "Connected" && binding.session.permission === "Approved" && !this.disposed ? binding : null;
  }
  private isCurrent(binding: TransferSessionBinding): boolean {
    const latest = this.currentBinding();
    return !!latest && this.stateValue.generation === binding.generation && this.stateValue.sessionId === binding.session.sessionId &&
      this.stateValue.participantId === binding.session.participantId && latest.generation === binding.generation &&
      latest.session.sessionId === binding.session.sessionId && latest.session.participantId === binding.session.participantId &&
      latest.peerGeneration === binding.peerGeneration;
  }
  private isTransportReady(binding: TransferSessionBinding): boolean {
    const transport = binding.session.transport;
    return transport?.status === "Ready" && typeof transport.negotiationEpoch === "string" && typeof transport.readinessGeneration === "string" &&
      transportCounterToWireNumber(transport.negotiationEpoch) !== null && transportCounterToWireNumber(transport.readinessGeneration) !== null;
  }
  private matchesReadyTransport(snapshot: TransferSnapshot | null, binding: TransferSessionBinding): boolean {
    const transport = binding.session.transport;
    return !!snapshot && transport?.status === "Ready" && snapshot.negotiationEpoch === transport.negotiationEpoch &&
      snapshot.readinessGeneration === transport.readinessGeneration;
  }
  private diagnosticOptions(signal: AbortSignal, operation: "admission" | "read" | "decision" | "start" | "progress" | "verifying" | "outcome" | "cancel" | "current"): TransferRequestOptions {
    return { signal, onResponseStatus: (httpStatus) => {
      recordDiagnosticEvent("transfer_http_response", { httpStatus, operation }, this.diagnosticFlow);
      if (operation === "admission") recordDiagnosticEvent("admission_response", { httpStatus, operation, result: httpStatus >= 200 && httpStatus < 300 ? "accepted" : "rejected" }, this.diagnosticFlow);
    } };
  }
  private dispatch(action: Parameters<typeof transferReducer>[1]): void {
    const next = transferReducer(this.stateValue, action);
    if (next === this.stateValue) return;
    this.stateValue = next; this.notify();
  }
  private notify(): void { for (const listener of this.listeners) listener(); }
  private publishVisualProgress(binding: TransferSessionBinding, snapshot: TransferSnapshot, role: "sender" | "receiver", bytes: number,
    phase: LocalTransferProgress["phase"], immediate = false): void {
    if (!this.isCurrent(binding) || this.engineTransferId !== snapshot.transferId || this.stateValue.snapshot?.sessionId !== snapshot.sessionId ||
        this.stateValue.snapshot.transferId !== snapshot.transferId || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > snapshot.metadata.declaredBytes) return;
    const participantId = binding.session.participantId;
    if ((role === "sender" ? snapshot.senderParticipantId : snapshot.receiverParticipantId) !== participantId) return;
    const progress: LocalTransferProgress = Object.freeze({ generation: binding.generation, sessionId: snapshot.sessionId, transferId: snapshot.transferId,
      role, bytes, totalBytes: snapshot.metadata.declaredBytes, phase });
    const current = this.stateValue.localProgress;
    const pending = this.pendingVisualProgress;
    if ((current?.transferId === progress.transferId && current.role === role && bytes < current.bytes) ||
        (pending?.transferId === progress.transferId && pending.role === role && bytes < pending.bytes)) return;
    if (current?.transferId === progress.transferId && current.role === role && current.bytes === bytes && current.phase === phase && !pending) return;
    const bucket = progress.totalBytes <= 0 ? 0 : Math.min(100, Math.floor((bytes / progress.totalBytes) * 100 / 25) * 25);
    if (bucket !== this.lastDiagnosticProgressBucket) {
      this.lastDiagnosticProgressBucket = bucket;
      recordDiagnosticEvent("transfer_progress", { progressBucket: bucket, transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: role }, this.diagnosticFlow);
    }
    const phaseChanged = current?.transferId === progress.transferId && current.role === role && current.phase !== phase;
    const publishNow = () => {
      this.pendingVisualProgress = null;
      if (this.visualProgressTimer !== null) clearTimeout(this.visualProgressTimer);
      this.visualProgressTimer = null;
      this.lastVisualProgressAt = monotonicNow();
      this.dispatch({ type: "localProgress", generation: progress.generation, sessionId: progress.sessionId, transferId: progress.transferId, role, progress });
    };
    if (immediate || phase === "finalizing" || phaseChanged) { publishNow(); return; }
    const remaining = VISUAL_PROGRESS_MIN_INTERVAL_MS - (monotonicNow() - this.lastVisualProgressAt);
    if (remaining <= 0) { publishNow(); return; }
    this.pendingVisualProgress = progress;
    if (this.visualProgressTimer === null) this.visualProgressTimer = setTimeout(() => {
      this.visualProgressTimer = null;
      const latest = this.pendingVisualProgress;
      if (!latest) return;
      this.pendingVisualProgress = null;
      const latestBinding = this.currentBinding();
      const latestSnapshot = this.stateValue.snapshot;
      if (!latestBinding || latestBinding.generation !== latest.generation || !latestSnapshot || latestSnapshot.sessionId !== latest.sessionId ||
          latestSnapshot.transferId !== latest.transferId || this.engineTransferId !== latest.transferId) return;
      this.lastVisualProgressAt = monotonicNow();
      this.dispatch({ type: "localProgress", generation: latest.generation, sessionId: latest.sessionId, transferId: latest.transferId,
        role: latest.role, progress: latest });
    }, Math.max(0, remaining));
  }
  private clearVisualProgress(clearValue: boolean): void {
    if (this.visualProgressTimer !== null) clearTimeout(this.visualProgressTimer);
    this.visualProgressTimer = null; this.pendingVisualProgress = null; this.lastVisualProgressAt = Number.NEGATIVE_INFINITY;
    const progress = this.stateValue.localProgress;
    if (clearValue && progress) this.dispatch({ type: "localProgress", generation: progress.generation, sessionId: progress.sessionId,
      transferId: progress.transferId, role: progress.role, progress: null });
  }
  private settleRetainedFile(sessionId: string, transferId: string, binding: TransferSessionBinding): void {
    if (!this.isCurrent(binding)) return;
    const retained = this.completedOwner?.getSnapshot().items.find((item) => item.sessionId === sessionId && item.transferId === transferId);
    if (!retained) return;
    const current = this.stateValue.snapshot;
    if (current?.sessionId !== sessionId || current.transferId !== transferId) {
      if (retained.backendStatus === "Pending") this.completedOwner?.setBackendStatus(sessionId, transferId, "Unconfirmed");
    } else if (current.status === "Completed") {
      this.completedOwner?.setBackendStatus(sessionId, transferId, "Completed");
    } else if (current.status === "Failed") {
      this.completedOwner?.setBackendStatus(sessionId, transferId, "Failed");
    } else if (isTerminal(current.status)) {
      if (retained.backendStatus === "Pending") this.completedOwner?.setBackendStatus(sessionId, transferId, "Unconfirmed");
    } else if (current.status === "Verifying" && current.receiverReportedSuccess) {
      // The receiver's report is recorded; keep Pending while bilateral reconciliation awaits the sender.
      return;
    } else if (retained.backendStatus === "Pending") {
      this.completedOwner?.setBackendStatus(sessionId, transferId, "Unconfirmed");
    }
  }
  private settlePriorPendingFile(snapshot: TransferSnapshot): void {
    const retained = this.completedOwner?.getSnapshot().items.find((item) => item.sessionId === snapshot.sessionId && item.transferId === snapshot.transferId && item.backendStatus === "Pending");
    if (!retained) return;
    const status = snapshot.status === "Completed" ? "Completed" : snapshot.status === "Failed" ? "Failed" : "Unconfirmed";
    this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, status);
  }
  private revokeAuthorization(): void { if (this.authorizationKey) { this.authorizationKey = null; this.options?.onAuthorization?.(null); } }

  private schedulePendingReconciliation(): void {
    if (this.cancellationIntent) return;
    let revisionOutstanding = this.pendingNotificationRevision !== null &&
      this.pendingNotificationRevision > (this.stateValue.sessionRevision ?? -1);
    if (revisionOutstanding && this.pendingNotificationRevision !== null) {
      if (this.scheduledNotificationRevision >= this.pendingNotificationRevision) {
        this.pendingNotificationRevision = null;
        revisionOutstanding = false;
      } else this.scheduledNotificationRevision = this.pendingNotificationRevision;
    }
    if (!this.reconcilePending && !revisionOutstanding) return;
    const foreground = this.reconcilePendingForeground;
    this.reconcilePending = false;
    this.reconcilePendingForeground = false;
    queueMicrotask(() => void this.reconcileCurrent(false, foreground));
  }

  private beginReconciliation(): void {
    this.reconcileCompletion = new Promise<void>((resolve) => { this.completeReconciliation = resolve; });
  }

  private endReconciliation(): void {
    const complete = this.completeReconciliation;
    this.completeReconciliation = null;
    this.reconcileCompletion = null;
    complete?.();
  }

  private async waitForReconciliation(): Promise<void> {
    while (this.reconcileCompletion) await this.reconcileCompletion;
  }

  private beginMutation(): boolean {
    if (this.mutationActive) return false;
    this.mutationActive = true;
    this.mutationCompletion = new Promise<void>((resolve) => { this.completeMutation = resolve; });
    return true;
  }

  private finishMutation(): void {
    if (!this.mutationActive) return;
    this.mutationActive = false;
    const complete = this.completeMutation;
    this.completeMutation = null;
    this.mutationCompletion = null;
    complete?.();
  }

  private async waitForMutation(): Promise<void> {
    while (this.mutationCompletion) await this.mutationCompletion;
  }

  private ensureMessageSubscription(): void {
    const binding = this.currentBinding();
    const port = this.options?.getDataChannel?.() ?? null;
    const current = this.messageSubscription;
    if (current && binding && port === current.port && this.subscriptionMatches(current, binding)) return;
    this.clearMessageSubscription(current);
    if (!binding || !port || this.disposed) return;
    const subscription: MessageSubscription = { port, generation: binding.generation, sessionId: binding.session.sessionId,
      participantId: binding.session.participantId, peerGeneration: binding.peerGeneration, unsubscribe: null };
    this.messageSubscription = subscription;
    subscription.unsubscribe = port.subscribe((message) => this.receiveMessage(message, subscription));
    recordDiagnosticEvent("transfer_subscription_attached", { peerGeneration: binding.peerGeneration, result: "started" }, this.diagnosticFlow);
  }

  private clearMessageSubscription(subscription: MessageSubscription | null = this.messageSubscription): void {
    if (!subscription) return;
    if (this.messageSubscription === subscription) this.messageSubscription = null;
    subscription.unsubscribe?.();
    subscription.unsubscribe = null;
    recordDiagnosticEvent("transfer_subscription_retired", { peerGeneration: subscription.peerGeneration, result: "completed" }, this.diagnosticFlow);
  }

  private subscriptionMatches(subscription: MessageSubscription, binding: TransferSessionBinding): boolean {
    return subscription.generation === binding.generation && subscription.sessionId === binding.session.sessionId &&
      subscription.participantId === binding.session.participantId && subscription.peerGeneration === binding.peerGeneration;
  }

  private receiveMessage(message: DataChannelTransportMessage, subscription: MessageSubscription): void {
    const binding = this.currentBinding();
    if (this.messageSubscription !== subscription || !binding || !this.subscriptionMatches(subscription, binding) || !this.isCurrent(binding)) return;
    const snapshot = this.stateValue.snapshot;
    if (!binding || !snapshot || !binding.localTransportReady || isTerminal(snapshot.status)) return;
    if (message.kind === "control" && (message.message.sessionId !== snapshot.sessionId || message.message.transferId !== snapshot.transferId)) return;
    const stoppedLocally = this.locallyStoppedTransferKey === transferOwnershipKey(binding, snapshot.transferId);
    if (stoppedLocally && message.kind === "binary") return;
    if (stoppedLocally && message.kind === "control" && message.message.type !== "cancel") return;
    if (message.kind === "control" && message.message.type === "start") {
      recordDiagnosticEvent("transfer_start_received", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "receiver" }, this.diagnosticFlow);
      this.receiveStartControl(message.message, snapshot, binding);
      return;
    }
    if (message.kind === "control" && message.message.type === "receiver-ready") {
      const gate = this.readiness;
      if (!gate || gate.transferId !== message.message.transferId || gate.generation !== binding.generation ||
          snapshot.senderParticipantId !== binding.session.participantId || !this.isCurrent(binding) || gate.settled) return;
      if (monotonicNow() >= gate.deadlineAt) { gate.resolve(false); return; }
      if (!gate.startSent) { gate.resolve(false); return; }
      recordDiagnosticEvent("receiver_ready_received", { transferStatus: snapshot.status, direction: "sender" }, this.diagnosticFlow);
      gate.resolve(true);
      return;
    }
    if (message.kind === "binary") {
      if (snapshot.receiverParticipantId !== binding.session.participantId || !this.receiver || this.receiverTransferMismatch(message.frame.transferId)) return;
      if (this.receiver.receivedBytes === 0) recordDiagnosticEvent("binary_receive_started", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "receiver" }, this.diagnosticFlow);
      const result = this.receiver.acceptFrame(message.frame);
      if (!result.ok) this.failTransfer(result.failure ?? "invalid_frame");
      else this.queueProgress(this.receiver.receivedBytes);
      return;
    }
    if (message.kind === "control" && message.message.type === "end") {
      if (snapshot.receiverParticipantId !== binding.session.participantId || !this.receiver) return;
      const assembled = this.receiver.acceptControl(message.message);
      if (!assembled.ok || !assembled.file) { this.failTransfer(assembled.failure ?? "assembly_failed"); return; }
      const reservation = this.incomingReservation;
      if (!reservation || reservation.transferId !== snapshot.transferId || reservation.sessionId !== snapshot.sessionId || reservation.generation !== binding.generation ||
          !(assembled.file.kind === "file" ? this.completedOwner?.retainReserved(reservation.token, assembled.file, "Pending") : this.completedOwner?.retainTextLinkReserved(reservation.token, assembled.file, "Pending"))) { this.failTransfer("assembly_failed"); return; }
      this.incomingReservation = null;
      this.publishVisualProgress(binding, snapshot, "receiver", assembled.file.size, "finalizing", true);
      void this.finishReceiver(assembled.file.size, assembled.file.chunkCount);
      return;
    }
    if (message.kind === "control" && message.message.type === "completion-ack") {
      if (snapshot.senderParticipantId === binding.session.participantId && ["Transferring", "Verifying"].includes(snapshot.status) &&
          message.message.totalBytes === snapshot.metadata.declaredBytes &&
          this.senderExpectedChunks !== null && message.message.chunkCount === this.senderExpectedChunks) {
        this.senderAcknowledgementObserved = true;
        recordDiagnosticEvent("completion_acknowledgement", { transferStatus: snapshot.status, direction: "sender" }, this.diagnosticFlow);
        if (snapshot.status === "Verifying") void this.reportOutcome("Succeeded", undefined, true);
      }
    }
    if (message.kind === "control" && message.message.type === "cancel" && isNonterminal(snapshot)) {
      const key = transferOwnershipKey(binding, snapshot.transferId);
      if (this.cancellationIntent?.key !== key) {
        this.locallyStoppedTransferKey = key;
        this.stopLocalTransferWork(binding, snapshot.transferId);
        this.revokeAuthorization();
        void this.reconcileTransfer(snapshot.transferId).then((applied) => {
          const current = this.stateValue.snapshot;
          if (applied && current?.transferId === snapshot.transferId && isNonterminal(current))
            this.dispatch({ type: "failed", generation: binding.generation,
              message: "The other participant requested cancellation, but it is not yet confirmed. Cancel the transfer to confirm the change." });
        });
      }
    }
    if (message.kind === "control" && message.message.type === "failure" && ["Accepted", "Transferring", "Verifying"].includes(snapshot.status))
      this.failTransfer(mapProtocolFailure(message.message.code));
  }

  private receiveStartControl(message: StartControl, snapshot: TransferSnapshot, binding: TransferSessionBinding): void {
    const reservation = this.incomingReservation;
    if (snapshot.receiverParticipantId !== binding.session.participantId || message.transferId !== snapshot.transferId ||
        !reservation || reservation.generation !== binding.generation || reservation.sessionId !== snapshot.sessionId || reservation.transferId !== snapshot.transferId ||
        message.kind !== (snapshot.metadata.kind === "File" ? "file" : snapshot.metadata.kind.toLowerCase()) || message.expectedBytes !== snapshot.metadata.declaredBytes) return;
    const port = this.options?.getDataChannel?.();
    const limit = port ? readNegotiatedMessageLimit(port.limit) : { kind: "unavailable" as const };
    const maximumPayload = limit.kind === "finite" ? Math.max(0, Math.min(16_384, limit.bytes - 56)) : limit.kind === "unlimited" ? 16_384 : 0;
    if (maximumPayload < 1 || message.chunkPayloadSize > maximumPayload) { void this.failTransfer("unsupported_message_size"); return; }

    if (this.currentStartMessage) {
      if (sameStart(this.currentStartMessage, message)) return;
      void this.failTransfer("invalid_metadata");
      return;
    }
    if (snapshot.status !== "Transferring") {
      const pending = this.retainedStart;
      if (pending) {
        if (monotonicNow() >= pending.deadlineAt) { this.clearRetainedStart(); void this.failTransfer("deadline_exceeded"); return; }
        if (sameStart(pending.message, message)) return;
        void this.failTransfer("invalid_metadata");
        return;
      }
      const record: RetainedStart = {
        binding,
        message,
        deadlineAt: monotonicNow() + RECEIVER_READINESS_DEADLINE_MS,
        timer: setTimeout(() => {
          if (this.retainedStart !== record) return;
          this.clearRetainedStart();
          void this.failTransfer("deadline_exceeded");
        }, RECEIVER_READINESS_DEADLINE_MS),
      };
      this.retainedStart = record;
      this.earlyStartReconciledTransferId = snapshot.transferId;
      void this.reconcileTransfer(snapshot.transferId);
      return;
    }
    this.installReceiverAndReplyReady(message, snapshot, binding);
  }

  private processRetainedStart(snapshot: TransferSnapshot, binding: TransferSessionBinding): void {
    const retained = this.retainedStart;
    if (retained && monotonicNow() >= retained.deadlineAt) { this.clearRetainedStart(); void this.failTransfer("deadline_exceeded"); return; }
    if (!retained || retained.message.transferId !== snapshot.transferId || retained.binding.generation !== binding.generation ||
        retained.binding.session.sessionId !== binding.session.sessionId || retained.binding.session.participantId !== binding.session.participantId || !this.isCurrent(binding)) return;
    this.clearRetainedStart();
    this.installReceiverAndReplyReady(retained.message, snapshot, binding);
  }

  private installReceiverAndReplyReady(message: StartControl, snapshot: TransferSnapshot, binding: TransferSessionBinding): void {
    if (snapshot.status !== "Transferring" || snapshot.transferId !== message.transferId ||
        snapshot.receiverParticipantId !== binding.session.participantId || !this.isCurrent(binding) || !this.capabilityAllows("control:receiver-ready")) return;
    if (this.currentStartMessage) return;
    this.stopEngines();
    this.engineTransferId = snapshot.transferId;
    this.currentStartMessage = message;
    const port = this.options?.getDataChannel?.();
    const limit = port ? readNegotiatedMessageLimit(port.limit) : { kind: "unavailable" as const };
    const maximumPayloadBytes = limit.kind === "finite" ? Math.max(0, Math.min(16_384, limit.bytes - 56)) : limit.kind === "unlimited" ? 16_384 : 0;
    try {
      this.receiver = new FileReceiver({ sessionId: snapshot.sessionId, transferId: snapshot.transferId, generation: binding.generation,
        expectedBytes: snapshot.metadata.declaredBytes, fileName: snapshot.metadata.kind === "File" ? safeReceivedName(snapshot.metadata.fileName) : "",
        kind: snapshot.metadata.kind === "File" ? "file" : snapshot.metadata.kind.toLowerCase() as "text" | "link",
        utf16CodeUnits: snapshot.metadata.utf16CodeUnits, maximumPayloadBytes,
        isAuthorized: () => this.receiverAuthorized(snapshot.transferId),
        onProgress: (bytes) => this.publishVisualProgress(binding, snapshot, "receiver", bytes, "transferring") });
    } catch { void this.failTransfer("assembly_failed"); return; }
    recordDiagnosticEvent("receiver_engine_initialized", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "receiver" }, this.diagnosticFlow);
    this.publishVisualProgress(binding, snapshot, "receiver", 0, "waiting", true);
    const accepted = this.receiver.acceptControl(message);
    if (!accepted.ok || !this.receiver || !this.receiverAuthorized(snapshot.transferId)) {
      void this.failTransfer(accepted.failure ?? "unauthorized");
      return;
    }
    const ready: TransferControlMessage = { v: 1, type: "receiver-ready", sessionId: snapshot.sessionId, transferId: snapshot.transferId };
    if (!port || !this.capabilityAllows("control:receiver-ready")) { void this.failTransfer("channel_interrupted"); return; }
    recordDiagnosticEvent("receiver_ready_sent", { transferStatus: snapshot.status, direction: "receiver" }, this.diagnosticFlow);
    void port.sendControl(ready, new AbortController().signal).then((result) => {
      if (!result.sent && this.isCurrent(binding) && this.stateValue.snapshot?.transferId === snapshot.transferId)
        void this.failTransfer("channel_interrupted");
    });
  }

  private prepareReceiverReadiness(transferId: string, binding: TransferSessionBinding, signal: AbortSignal): ReceiverReadinessGate {
    this.clearReadiness();
    let resolvePromise!: (value: boolean) => void;
    const promise = new Promise<boolean>((resolve) => { resolvePromise = resolve; });
    const deadlineAt = monotonicNow() + RECEIVER_READINESS_DEADLINE_MS;
    const gate: PendingReadiness = {
      transferId, generation: binding.generation, deadlineAt, startSent: false, settled: false, resolve: () => undefined,
      timer: setTimeout(() => finish(false), RECEIVER_READINESS_DEADLINE_MS),
      abort: () => finish(false),
    };
    const finish = (value: boolean) => {
      if (gate.settled) return;
      gate.settled = true;
      clearTimeout(gate.timer);
      signal.removeEventListener("abort", gate.abort);
      resolvePromise(value);
    };
    gate.resolve = finish;
    if (signal.aborted) finish(false);
    else signal.addEventListener("abort", gate.abort, { once: true });
    this.readiness = gate;
    return {
      markStartSent: () => { if (this.readiness === gate && !gate.settled && this.isCurrent(binding)) gate.startSent = true; },
      wait: () => promise,
      dispose: () => {
        finish(false);
        if (this.readiness === gate) this.readiness = null;
      },
    };
  }

  private clearReadiness(): void {
    const gate = this.readiness;
    if (!gate) return;
    gate.resolve(false);
    this.readiness = null;
  }

  private clearRetainedStart(): void {
    if (!this.retainedStart) return;
    clearTimeout(this.retainedStart.timer);
    this.retainedStart = null;
    this.earlyStartReconciledTransferId = null;
  }

  private async beginSender(snapshot: TransferSnapshot, binding: TransferSessionBinding): Promise<void> {
    if (this.sender || !binding.localTransportReady) return;
    const fileMode = snapshot.metadata.kind === "File";
    const file = fileMode && this.fileTransferId === snapshot.transferId ? this.file : null;
    const text = !fileMode && this.textTransfer?.transferId === snapshot.transferId && this.textTransfer.generation === binding.generation ? this.textTransfer : null;
    if (!fileMode && snapshot.status === "Accepted" && snapshot.senderParticipantId === binding.session.participantId && !text) {
      await this.failMutation("local_transfer_failed"); return;
    }
    if (!this.options?.getDataChannel) return;
    const source: Blob | null = file ?? text?.blob ?? null;
    if (!source || (fileMode && !file) || (!fileMode && !text)) return;
    const port = this.options.getDataChannel(); if (!port) return;
    const id = { sessionId: snapshot.sessionId, transferId: snapshot.transferId, participantId: binding.session.participantId, generation: binding.generation };
    const wireKind = fileMode ? "file" : snapshot.metadata.kind.toLowerCase() as "text" | "link";
    const provisionalStart: TransferControlMessage = { v: 1, type: "start", sessionId: id.sessionId, transferId: id.transferId, kind: wireKind, expectedBytes: source.size, chunkPayloadSize: 1 };
    const control = { v: 1, type: "end", sessionId: id.sessionId, transferId: id.transferId, chunkCount: 0, totalBytes: source.size } as const;
    const plan = planTransferSizing(readNegotiatedMessageLimit(port.limit), source.size, Math.max(new TextEncoder().encode(JSON.stringify(provisionalStart)).length, new TextEncoder().encode(JSON.stringify(control)).length));
    if (!plan.supported) { await this.failMutation("unsupported_message_size"); return; }
    this.senderExpectedChunks = plan.requiredChunkCount;
    const engine = new FileSender({ identity: id, file: source, fileName: snapshot.metadata.fileName ?? "content", expectedBytes: snapshot.metadata.declaredBytes, kind: wireKind,
      getLimit: () => readNegotiatedMessageLimit(port.limit), isAccepted: () => this.stateValue.snapshot?.transferId === snapshot.transferId && ["Accepted", "Transferring"].includes(this.stateValue.snapshot.status) && this.isCurrent(binding),
      isAuthorized: () => this.senderAuthorized(snapshot.transferId, binding), sendControl: (message, signal) => {
        if (message.type === "start") recordDiagnosticEvent("transfer_start_sent", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "sender" }, this.diagnosticFlow);
        return port.sendControl(message, signal);
      }, sendFrame: (frame, signal) => port.sendFrame(frame, signal),
      start: (signal) => this.runStart(snapshot, binding, signal),
      prepareReceiverReadiness: (signal) => this.prepareReceiverReadiness(snapshot.transferId, binding, signal),
      onLocalProgress: (bytes) => this.publishVisualProgress(binding, snapshot, "sender", bytes,
        bytes >= snapshot.metadata.declaredBytes ? "finalizing" : "transferring") });
    this.sender = engine; this.engineTransferId = snapshot.transferId;
    recordDiagnosticEvent("sender_engine_initialized", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "sender" }, this.diagnosticFlow);
    this.publishVisualProgress(binding, snapshot, "sender", 0, "waiting", true);
    recordDiagnosticEvent("binary_send_started", { transferStatus: snapshot.status, transferKind: snapshot.metadata.kind, direction: "sender" }, this.diagnosticFlow);
    const sent = await engine.send();
    if (sent.sent && this.isCurrent(binding) && this.stateValue.snapshot?.transferId === snapshot.transferId)
      this.publishVisualProgress(binding, snapshot, "sender", sent.bytes, "finalizing", true);
    if (!sent.sent && sent.failure !== "not_authorized" && sent.failure !== "cancelled") await this.failMutation(sent.failure ?? "operation_failed");
  }

  private async runStart(snapshot: TransferSnapshot, binding: TransferSessionBinding, signal: AbortSignal): Promise<boolean> {
    const ok = await this.runMutationOperation("start", snapshot, binding, signal);
    const reconciledStart = this.stateValue.snapshot?.transferId === snapshot.transferId && this.stateValue.snapshot.status === "Transferring";
    return (ok || reconciledStart) && reconciledStart && this.capabilityAllows("control:start");
  }

  private async finishReceiver(bytes: number, chunks: number): Promise<void> {
    const snapshot = this.stateValue.snapshot; const binding = this.currentBinding(); if (!snapshot || !binding || snapshot.receiverParticipantId !== binding.session.participantId) return;
    this.stopProgressTimer();
    if (bytes > snapshot.receivedBytes) {
      const progress = await this.enqueueProgress(bytes, snapshot.transferId, binding.generation);
      const afterProgress = this.stateValue.snapshot;
      if (!this.isCurrent(binding) || afterProgress?.transferId !== snapshot.transferId) return;
      if (!progress && (afterProgress.receivedBytes ?? 0) < bytes) { this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding); return; }
      if (!["Transferring", "Verifying", "Completed"].includes(afterProgress.status)) {
        this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding); return;
      }
    }
    let current = this.stateValue.snapshot;
    if (current?.transferId !== snapshot.transferId || !this.isCurrent(binding)) return;
    if (current.status === "Completed") { this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, "Completed"); return; }
    if (current.status !== "Verifying") {
      recordDiagnosticEvent("transfer_verification_started", { transferStatus: current.status, transferKind: current.metadata.kind, direction: "receiver" }, this.diagnosticFlow);
      const verified = await this.runMutationOperation("verifying", current, binding, new AbortController().signal, bytes);
      current = this.stateValue.snapshot;
      if (!verified && current?.transferId === snapshot.transferId && current.status !== "Verifying" && current.status !== "Completed") {
        this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding); return;
      }
    }
    current = this.stateValue.snapshot;
    if (current?.transferId === snapshot.transferId && current.status === "Completed") { this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId, "Completed"); return; }
    const port = this.options?.getDataChannel?.();
    if (!current || current.transferId !== snapshot.transferId || current.status !== "Verifying" || !port || !this.capabilityAllows("control:completion-ack")) { this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding); return; }
    const controller = new AbortController();
    this.completionAckController?.abort();
    this.completionAckController = controller;
    const ack: TransferControlMessage = { v: 1, type: "completion-ack", sessionId: current.sessionId, transferId: current.transferId, chunkCount: chunks, totalBytes: bytes };
    try {
      const ackSent = await port.sendControl(ack, controller.signal);
      if (controller.signal.aborted || !this.isCurrent(binding)) return;
      recordDiagnosticEvent("completion_acknowledgement", { transferStatus: current.status, direction: "receiver", result: ackSent.sent ? "accepted" : "failed" }, this.diagnosticFlow);
      if (!ackSent.sent) { this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding); return; }
      const outcomeAccepted = await this.reportOutcome("Succeeded", undefined, true);
      if (!this.isCurrent(binding)) return;
      const outcomeSnapshot = this.stateValue.snapshot;
      if (outcomeAccepted && outcomeSnapshot?.sessionId === snapshot.sessionId && outcomeSnapshot.transferId === snapshot.transferId &&
          outcomeSnapshot.status === "Verifying" && outcomeSnapshot.receiverReportedSuccess) return;
      this.settleRetainedFile(snapshot.sessionId, snapshot.transferId, binding);
    } finally {
      if (this.completionAckController === controller) this.completionAckController = null;
    }
  }

  private queueProgress(bytes: number): void {
    if (this.cancellationRequested) return;
    const transferId = this.stateValue.snapshot?.transferId; const generation = this.stateValue.generation;
    if (!transferId) return;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes <= (this.stateValue.snapshot?.receivedBytes ?? 0)) return;
    if (this.pendingProgress?.transferId === transferId && bytes <= this.pendingProgress.bytes) return;
    this.pendingProgress = { bytes, transferId, generation };
    this.scheduleProgressDispatch();
  }

  private enqueueProgress(bytes: number, transferId = this.stateValue.snapshot?.transferId ?? "", generation = this.stateValue.generation): Promise<boolean> {
    const snapshot = this.stateValue.snapshot;
    if (this.disposed || !snapshot || snapshot.transferId !== transferId || bytes <= snapshot.receivedBytes) return Promise.resolve(!!snapshot && snapshot.transferId === transferId && snapshot.receivedBytes >= bytes);
    if (this.progressWaiter) this.settleProgressWaiter(false);
    const result = new Promise<boolean>((resolve) => {
      this.progressWaiter = { bytes, transferId, generation, resolve };
    });
    if (!this.pendingProgress || this.pendingProgress.transferId !== transferId || bytes > this.pendingProgress.bytes)
      this.pendingProgress = { bytes, transferId, generation };
    this.scheduleProgressDispatch();
    return result;
  }

  private async reportProgress(bytes: number, transferId: string, generation: number): Promise<boolean> {
    const snap = this.stateValue.snapshot; const binding = this.currentBinding();
    if (this.cancellationRequested || !snap || snap.status !== "Transferring" || !binding || snap.transferId !== transferId || binding.generation !== generation || bytes <= snap.receivedBytes || bytes > snap.metadata.declaredBytes || this.mutationActive) return false;
    const task = this.runMutationOperation("progress", snap, binding, new AbortController().signal, bytes);
    this.engineMutationTask = task;
    const ok = await task;
    if (this.engineMutationTask === task) this.engineMutationTask = null;
    const waiter = this.progressWaiter; const receivedBytes = this.stateValue.snapshot?.receivedBytes;
    if (ok && waiter?.transferId === transferId && receivedBytes !== undefined && receivedBytes >= waiter.bytes)
      this.settleProgressWaiter(true);
    return ok;
  }

  private scheduleProgressDispatch(): void {
    if (this.progressTimer !== null || !this.pendingProgress || this.disposed || this.cancellationRequested) return;
    if (this.mutationActive || this.reconcileActive) return;
    const binding = this.currentBinding();
    if (!binding || binding.generation !== this.pendingProgress.generation) { this.clearPendingProgress(); return; }
    const now = monotonicNow(); const budget = progressBudgetFor(binding, now);
    if (!budget) { this.failPendingProgress(); return; }
    const intervalWait = budget.lastDispatchAt === null ? 0 : Math.max(0, PROGRESS_MIN_INTERVAL_MS - (now - budget.lastDispatchAt));
    const cooldownWait = Math.max(0, budget.cooldownUntil - now);
    if (budget.inFlight) {
      if (this.engineMutationTask !== null) return;
      if (this.progressBudgetWake?.budget !== budget) {
        if (budget.waiters.size >= MAX_PROGRESS_BUDGET_WAITERS) { this.failPendingProgress(); return; }
        const wake = () => {
          budget.waiters.delete(wake);
          if (this.progressBudgetWake?.wake === wake) this.progressBudgetWake = null;
          this.scheduleProgressDispatch();
        };
        budget.waiters.add(wake);
        this.progressBudgetWake = { budget, wake };
      }
      return;
    }
    const delay = Math.max(intervalWait, cooldownWait);
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      void this.dispatchPendingProgress();
    }, Math.max(1, delay));
  }

  private async dispatchPendingProgress(): Promise<void> {
    const pending = this.pendingProgress;
    if (!pending || this.disposed || this.cancellationRequested) return;
    const binding = this.currentBinding(); const snapshot = this.stateValue.snapshot;
    if (!binding || binding.generation !== pending.generation || !snapshot || snapshot.transferId !== pending.transferId || snapshot.status !== "Transferring") {
      this.clearPendingProgress(); return;
    }
    const now = monotonicNow(); const budget = progressBudgetFor(binding, now);
    if (!budget) { this.failPendingProgress(); return; }
    const intervalWait = budget.lastDispatchAt === null ? 0 : Math.max(0, PROGRESS_MIN_INTERVAL_MS - (now - budget.lastDispatchAt));
    if (this.mutationActive || this.reconcileActive) return;
    if (budget.inFlight) { this.scheduleProgressDispatch(); return; }
    if (intervalWait > 0 || budget.cooldownUntil > now) { this.scheduleProgressDispatch(); return; }
    if (!Number.isSafeInteger(pending.bytes) || pending.bytes <= snapshot.receivedBytes || pending.bytes > snapshot.metadata.declaredBytes ||
        (budget.attemptedTransferId === pending.transferId && pending.bytes <= budget.attemptedBytes)) {
      this.pendingProgress = null;
      this.settleProgressWaiter(false);
      return;
    }
    if (budget.cooldownUntil > 0 && (budget.lastConfirmedDispatchAt === null ||
        Math.max(now, budget.cooldownUntil) + PROGRESS_REQUEST_DEADLINE_MS >= budget.lastConfirmedDispatchAt + TRANSFER_INACTIVITY_MS)) { this.failPendingProgress(); return; }
    this.pendingProgress = null;
    budget.attemptedTransferId = pending.transferId;
    budget.attemptedBytes = pending.bytes;
    budget.lastDispatchAt = now;
    budget.inFlight = true;
    try {
      const succeeded = await this.reportProgress(pending.bytes, pending.transferId, pending.generation);
      if (succeeded) { budget.inactivityTransferId = pending.transferId; budget.lastConfirmedDispatchAt = now; }
      else if (this.progressWaiter?.transferId === pending.transferId && this.progressWaiter.bytes === pending.bytes)
        this.settleProgressWaiter(false);
    } finally {
      budget.inFlight = false;
      const waitingCoordinators = [...budget.waiters];
      budget.waiters.clear();
      for (const wake of waitingCoordinators) wake();
      this.scheduleProgressDispatch();
    }
  }

  private failPendingProgress(affectedTransferId?: string): void {
    const pending = this.pendingProgress;
    this.pendingProgress = null;
    this.stopProgressTimer();
    this.settleProgressWaiter(false);
    const transferId = pending?.transferId ?? affectedTransferId;
    if (transferId && this.stateValue.snapshot?.transferId === transferId) {
      this.stopEngines();
      const snapshot = this.stateValue.snapshot;
      if (snapshot) this.completedOwner?.setBackendStatus(snapshot.sessionId, snapshot.transferId,
        snapshot.status === "Completed" ? "Completed" : snapshot.status === "Failed" ? "Failed" : "Unconfirmed");
    }
  }

  private settleProgressWaiter(value: boolean): void {
    const waiter = this.progressWaiter;
    if (!waiter) return;
    this.progressWaiter = null;
    waiter.resolve(value);
  }

  private clearPendingProgress(): void {
    this.pendingProgress = null;
    this.stopProgressTimer();
    if (this.progressBudgetWake) {
      this.progressBudgetWake.budget.waiters.delete(this.progressBudgetWake.wake);
      this.progressBudgetWake = null;
    }
    this.settleProgressWaiter(false);
  }

  private async reportOutcome(outcome: "Succeeded" | "Failed", reasonCode?: string, acknowledgementConfirmed = false): Promise<boolean> {
    const snap = this.stateValue.snapshot; const binding = this.currentBinding();
    if (!snap || !binding || this.mutationActive) return false;
    recordDiagnosticEvent("outcome_reported", { transferStatus: snap.status, transferKind: snap.metadata.kind,
      direction: snap.receiverParticipantId === binding.session.participantId ? "receiver" : "sender",
      result: outcome === "Succeeded" && acknowledgementConfirmed ? "success" : "failed",
      reason: outcome === "Failed" ? safeDiagnosticFailureReason(reasonCode) : "unknown" }, this.diagnosticFlow);
    return this.runMutationOperation("outcome", snap, binding, new AbortController().signal, undefined, outcome, reasonCode, acknowledgementConfirmed);
  }

  private async runMutationOperation(kind: "start" | "progress" | "verifying" | "outcome", snapshot: TransferSnapshot, binding: TransferSessionBinding,
    signal: AbortSignal, bytes?: number, outcome?: "Succeeded" | "Failed", reasonCode?: string, acknowledgementConfirmed = false): Promise<boolean> {
    if (!this.beginMutation()) return false;
    if (!this.options || !this.isCurrent(binding)) { this.finishMutation(); return false; }
    if (kind !== "progress") this.dispatch({ type: "mutation", generation: binding.generation, mutation: kind });
    this.engineOperationController = new AbortController();
    const controller = this.engineOperationController;
    const propagateAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", propagateAbort, { once: true });
    let mutationSucceeded = false;
    let reconcileStaleResponse = false;
    let reconcileAmbiguousOutcome = false;
    try {
      const sequence = this.stateValue.operationSequence;
      if (sequence === null || !Number.isSafeInteger(sequence) || sequence < 1) return false;
      const result = await this.options.useCredential(binding.session.sessionId, binding.session.participantId, (secret) => {
        const base = { operationId: crypto.randomUUID(), operationSequence: sequence, expectedRevision: this.stateValue.snapshot?.transferRevision ?? snapshot.transferRevision };
        const transferBinding = { expectedNegotiationEpoch: snapshot.negotiationEpoch, expectedReadinessGeneration: snapshot.readinessGeneration };
        if (kind === "start") return transferApi.start(snapshot.sessionId, snapshot.transferId, secret,
          { ...base, ...transferBinding } satisfies BoundTransferOperationRequest, this.diagnosticOptions(controller.signal, "start"));
        if (kind === "progress") return transferApi.progress(snapshot.sessionId, snapshot.transferId, secret,
          { ...base, ...transferBinding, receivedBytes: bytes ?? 0 }, this.diagnosticOptions(controller.signal, "progress"));
        if (kind === "verifying") return transferApi.verifying(snapshot.sessionId, snapshot.transferId, secret,
          { ...base, ...transferBinding, receivedBytes: bytes ?? 0 }, this.diagnosticOptions(controller.signal, "verifying"));
        return outcome === "Succeeded" && acknowledgementConfirmed
          ? transferApi.outcome(snapshot.sessionId, snapshot.transferId, secret,
            { ...base, ...transferBinding, outcome, acknowledgementConfirmed: true }, this.diagnosticOptions(controller.signal, "outcome"))
          : transferApi.outcome(snapshot.sessionId, snapshot.transferId, secret,
            { ...base, outcome: "Failed", reasonCode: reasonCode ?? "local_transfer_failed", acknowledgementConfirmed: false }, this.diagnosticOptions(controller.signal, "outcome"));
      });
      if (!result || !this.isCurrent(binding) || this.stateValue.snapshot?.transferId !== snapshot.transferId) return false;
      mutationSucceeded = true;
      const responseApplied = this.apply(result, true);
      if (!responseApplied && !this.operationSatisfied(kind, snapshot.transferId, binding, bytes, outcome)) reconcileStaleResponse = true;
    } catch (error) {
      recordDiagnosticEvent("transfer_operation_failed", { operation: kind, errorCode: diagnosticErrorCode(error),
        httpStatus: error instanceof SessionApiError ? error.status : null,
        reason: error instanceof SessionApiError && error.kind === "request_timeout" ? "deadline" : "unknown" }, this.diagnosticFlow);
      if (this.isCurrent(binding) && !controller.signal.aborted) {
        this.dispatch({ type: "failed", generation: binding.generation, message: safeMessage(transferErrorCategory(error), error), retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null, diagnostic: diagnosticFor(kind, error) });
        if (kind === "progress" && error instanceof SessionApiError && error.status === 429 && error.code === "rate_limit_exceeded") {
          const now = monotonicNow(); const budget = progressBudgetFor(binding, now);
          if (budget) {
            const cooldown = Math.max(0, error.retryAfterMs ?? PROGRESS_COOLDOWN_FALLBACK_MS);
            budget.cooldownUntil = Math.max(budget.cooldownUntil, now + cooldown);
            if (budget.lastConfirmedDispatchAt === null || Math.max(now + cooldown, budget.lastDispatchAt ?? now) + PROGRESS_REQUEST_DEADLINE_MS >= budget.lastConfirmedDispatchAt + TRANSFER_INACTIVITY_MS)
              this.failPendingProgress(snapshot.transferId);
          }
          if (this.pendingProgress?.transferId === snapshot.transferId && this.pendingProgress.bytes <= (bytes ?? 0)) this.pendingProgress = null;
        } else {
          reconcileAmbiguousOutcome = true;
        }
      }
    }
    finally {
      signal.removeEventListener("abort", propagateAbort);
      const ownsMutation = this.engineOperationController === controller;
      if (ownsMutation) {
        this.engineOperationController = null;
        this.finishMutation();
      }
      if (this.isCurrent(binding) && kind !== "progress" && this.cancellationIntent?.key !== transferOwnershipKey(binding, snapshot.transferId))
        this.dispatch({ type: "mutation", generation: binding.generation, mutation: "none" });
      if (ownsMutation) {
        this.schedulePendingReconciliation();
        this.scheduleProgressDispatch();
      }
    }
    if ((reconcileStaleResponse || reconcileAmbiguousOutcome) && this.isCurrent(binding)) {
      await Promise.resolve();
      if (this.reconcileActive) await this.waitForReconciliation();
      else {
        await this.reconcileTransfer(snapshot.transferId, true);
        await this.waitForReconciliation();
      }
      await Promise.resolve();
      if (this.reconcileActive) await this.waitForReconciliation();
    }
    this.notify();
    return (mutationSucceeded || reconcileAmbiguousOutcome) && this.operationSatisfied(kind, snapshot.transferId, binding, bytes, outcome);
  }

  private operationSatisfied(kind: "start" | "progress" | "verifying" | "outcome", transferId: string, binding: TransferSessionBinding,
    bytes?: number, outcome?: "Succeeded" | "Failed"): boolean {
    const current = this.stateValue.snapshot;
    if (!current || current.sessionId !== binding.session.sessionId || current.transferId !== transferId || !this.isCurrent(binding)) return false;
    if (kind === "start") return ["Transferring", "Verifying", "Completed"].includes(current.status);
    if (kind === "progress") return current.receivedBytes >= (bytes ?? Number.MAX_SAFE_INTEGER) && ["Transferring", "Verifying", "Completed"].includes(current.status);
    if (kind === "verifying") return current.receivedBytes >= (bytes ?? Number.MAX_SAFE_INTEGER) && ["Verifying", "Completed"].includes(current.status);
    if (outcome === "Failed") return current.status === "Failed";
    return current.status === "Completed" || (binding.session.participantId === current.receiverParticipantId ? current.receiverReportedSuccess : current.senderReportedSuccess);
  }

  private async failTransfer(reason: string): Promise<void> {
    this.stopEngines(); this.receiver?.discardIncomplete(); this.receiver = null;
    const mapped = mapProtocolFailure(reason);
    await this.reportOutcome("Failed", mapped, false);
  }
  private async failMutation(reason: string): Promise<void> { await this.failTransfer(reason); }
  private capabilityAllows(message: Parameters<TransferAuthorizationCapability["allows"]>[0]): boolean {
    const snap = this.stateValue.snapshot; const binding = this.options?.getSession();
    const role = snap?.senderParticipantId === this.stateValue.participantId ? "sender" : "receiver";
    return !!snap && !!binding && this.authorizationKey !== null && isMessageAllowed(snap.status, role, message) &&
      (this.locallyStoppedTransferKey !== transferOwnershipKey(binding, snap.transferId) || message === "control:cancel") &&
      this.stateValue.localTransportReady && this.isCurrent(binding);
  }
  private receiverAuthorized(transferId: string): boolean {
    const snap = this.stateValue.snapshot; const binding = this.currentBinding();
    return !!snap && !!binding && this.authorizationKey !== null && snap.transferId === transferId && snap.receiverParticipantId === binding.session.participantId &&
      snap.status === "Transferring" && this.locallyStoppedTransferKey !== transferOwnershipKey(binding, transferId) && binding.localTransportReady &&
      this.matchesReadyTransport(snap, binding) && this.isCurrent(binding);
  }
  private senderAuthorized(transferId: string, binding: TransferSessionBinding): boolean {
    const snap = this.stateValue.snapshot;
    return !!snap && snap.transferId === transferId && snap.senderParticipantId === binding.session.participantId &&
      ["Accepted", "Transferring"].includes(snap.status) && this.locallyStoppedTransferKey !== transferOwnershipKey(binding, transferId) &&
      this.authorizationKey !== null && binding.localTransportReady && this.matchesReadyTransport(snap, binding) && this.isCurrent(binding);
  }
  private receiverTransferMismatch(id: string): boolean { return this.receiver === null || this.engineTransferId !== id; }
  private stopProgressTimer(): void { if (this.progressTimer) clearTimeout(this.progressTimer); this.progressTimer = null; }
  private stopEngines(preserveVisualValue = false): void {
    const hadEngine = this.sender !== null || this.receiver !== null;
    this.clearVisualProgress(!preserveVisualValue);
    this.sender?.dispose(); this.sender = null;
    this.receiver?.discardIncomplete(); this.receiver = null;
    if (hadEngine) recordDiagnosticEvent("transfer_engine_disposed", { result: "completed" }, this.diagnosticFlow);
    this.engineTransferId = null; this.senderExpectedChunks = null; this.senderAcknowledgementObserved = false; this.clearRetainedStart();
    this.clearReadiness(); this.currentStartMessage = null; this.clearPendingProgress(); this.engineOperationController?.abort(); this.completionAckController?.abort(); this.completionAckController = null;
  }
}

function diagnosticErrorCode(error: unknown): string {
  if (!(error instanceof SessionApiError)) return "unknown";
  switch (error.kind) {
    case "network_failure": return "network";
    case "request_timeout": return "timeout";
    case "authentication_or_authorization": return error.status === 403 ? "forbidden" : "unauthorized";
    case "rate_limited": return "rate_limited";
    case "service_unavailable": return "service_unavailable";
    case "state_conflict": return "conflict";
    case "unexpected_response": return "unexpected_response";
    default: return "unknown";
  }
}

function safeDiagnosticFailureReason(reason: string | undefined): string {
  if (!reason) return "unknown";
  if (reason === "deadline_exceeded") return "deadline";
  if (reason === "channel_interrupted" || reason === "transport_interrupted") return "transport_interrupted";
  if (reason === "capacity_exhausted") return "capacity_exhausted";
  if (reason === "receiver_rejected") return "receiver_rejected";
  return "unknown";
}

function isNonterminal(snapshot: TransferSnapshot | null): snapshot is TransferSnapshot { return !!snapshot && !["Completed", "Rejected", "Cancelled", "Failed"].includes(snapshot.status); }
function hasActiveTransfer(snapshot: TransferSnapshot | null): boolean { return isNonterminal(snapshot); }
function metadataMatches(snapshot: TransferSnapshot, selected: { name: string; size: number; mimeHint: string | null }): boolean {
  return snapshot.metadata.kind === "File" && snapshot.metadata.fileName === selected.name && snapshot.metadata.declaredBytes === selected.size && snapshot.metadata.mimeHint === selected.mimeHint;
}
function isTerminal(status: TransferSnapshot["status"]): boolean { return ["Completed", "Rejected", "Cancelled", "Failed"].includes(status); }
function isMessageAllowed(status: TransferSnapshot["status"], role: "sender" | "receiver", message: Parameters<TransferAuthorizationCapability["allows"]>[0]): boolean {
  if (isTerminal(status)) return false;
  if (message === "control:cancel") return status === "Requested" || status === "Accepted" || status === "Transferring" || status === "Verifying";
  if (status === "Requested") return false;
  if (message === "control:failure") return status === "Accepted" || status === "Transferring" || status === "Verifying";
  if (status === "Accepted") return false;
  if (message === "control:receiver-ready") return status === "Transferring" && role === "receiver";
  if (status === "Transferring") return role === "sender" && (message === "binary" || message === "control:start" || message === "control:end");
  return role === "receiver" && message === "control:completion-ack";
}
function transferOwnershipKey(binding: TransferSessionBinding, transferId: string): string {
  return `${binding.generation}:${binding.session.sessionId}:${binding.session.participantId}:${transferId}`;
}
function sameQueueBinding(binding: TransferSessionBinding, expected: FileQueueBinding): boolean {
  return binding.generation === expected.generation && binding.session.sessionId === expected.sessionId &&
    binding.session.participantId === expected.participantId && binding.session.status === "Connected" &&
    binding.session.permission === "Approved";
}
function mapProtocolFailure(code: string): string {
  if (code === "invalid_metadata" || code === "invalid_frame" || code === "invalid_sequence") return "receiver_validation_failed";
  if (code === "byte_count_mismatch") return "byte_count_mismatch";
  if (code === "assembly_failed") return "assembly_failed";
  if (code === "channel_closed" || code === "channel_error" || code === "not_ready" || code === "deadline_exceeded") return "channel_interrupted";
  return "local_transfer_failed";
}
function safeReceivedName(name: string | null): string { return name && isValidFileName(name) ? name : "received-file"; }
function monotonicNow(): number { return globalThis.performance?.now() ?? Date.now(); }
function diagnosticFor(requestCategory: string, error: unknown): import("../model/transferState").TransferDiagnostic | null {
  if (!(error instanceof SessionApiError)) return null;
  return { requestCategory, status: error.status, code: error.code, retryAfterMs: error.retryAfterMs };
}
function sameStart(left: StartControl, right: StartControl): boolean {
  return left.v === right.v && left.type === right.type && left.sessionId === right.sessionId && left.transferId === right.transferId &&
    left.kind === right.kind && left.expectedBytes === right.expectedBytes && left.chunkPayloadSize === right.chunkPayloadSize;
}
function safeMessage(category: ReturnType<typeof transferErrorCategory>, error?: unknown): string {
  switch (category) {
    case "busy": {
      if (error instanceof SessionApiError && error.code === "transfer_busy") return "Another transfer is currently active.";
      if (error instanceof SessionApiError && error.code === "stale_admission_sequence") return "Transfer information changed. Refreshing transfer status.";
      if (error instanceof SessionApiError && error.code === "stale_transfer_revision") return "Transfer status changed. Refreshing transfer information.";
      return "Transfer information changed. Refresh transfer status before trying again.";
    }
    case "expired": return "This transfer request has expired.";
    case "rejected": return "This transfer operation is no longer available.";
    case "authorization": return "Transfer authorization is no longer available.";
    case "rate_limited": {
      const retryMs = error instanceof SessionApiError ? error.retryAfterMs : null;
      return retryMs !== null && retryMs > 0 ? `Too many transfer requests. Try again in about ${Math.max(1, Math.ceil(retryMs / 1000))} seconds.` : "Too many transfer requests. Try again later.";
    }
    case "unavailable": return "Transfer service is temporarily unavailable.";
    case "timeout": return "The transfer request timed out. Its outcome may need reconciliation.";
    case "cancelled": return "The transfer request was cancelled.";
    case "network": return "Transfer status could not be reached.";
    case "unexpected": return "Transfer status could not be verified.";
  }
}

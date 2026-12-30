export const RUNTIME_DIAGNOSTIC_CAPACITY = 300;

export type DiagnosticEventName =
  | "picker_opened" | "picker_result" | "visibility_changed" | "page_hidden" | "page_shown" | "window_focused" | "window_blurred"
  | "file_drop_received" | "file_queue_add_result"
  | "execution_gap_observed" | "foreground_reconciliation_started" | "foreground_reconciliation_finished"
  | "recovery_operation_started" | "recovery_operation_finished" | "status_read_finished" | "replacement_rendezvous"
  | "session_snapshot_changed" | "peer_created" | "peer_retired" | "peer_replacement_started" | "peer_replacement_finished"
  | "transport_interrupted" | "recovery_state_changed" | "signalr_state_changed" | "transfer_subscription_attached" | "transfer_subscription_retired"
  | "sharing_eligibility_changed" | "sharing_click_received" | "sharing_click_handler_entered" | "queue_start_invoked" | "admission_guard_evaluated"
  | "admission_request_started" | "admission_response" | "admission_result" | "admission_reconciled"
  | "transfer_requested" | "transfer_notification_received" | "receiver_accept_started" | "authoritative_acceptance_confirmed"
  | "sender_engine_initialized" | "receiver_engine_initialized" | "transfer_start_sent" | "transfer_start_received"
  | "receiver_ready_sent" | "receiver_ready_received" | "binary_send_started" | "binary_receive_started"
  | "transfer_progress" | "transfer_verification_started" | "completion_acknowledgement" | "outcome_reported"
  | "transfer_terminal_settled" | "transfer_engine_disposed" | "transfer_http_response" | "transfer_operation_failed" | "transfer_reconciled" | "queue_settled" | "instrumentation_error";

export type DiagnosticCategory = "lifecycle" | "session" | "transport" | "recovery" | "sharing" | "queue" | "transfer" | "diagnostics";
export type DiagnosticReason = "session_not_connected" | "permission_not_approved" | "reconciliation_required" | "transport_not_ready" | "signalr_unavailable"
  | "peer_not_ready" | "transfer_contention" | "queue_owned" | "queue_empty" | "queue_not_ready" | "mutation_active"
  | "admission_cursor_missing" | "content_invalid" | "preparation_unavailable" | "no_session";

export interface DiagnosticFields {
  readonly sessionState?: string | null;
  readonly role?: string | null;
  readonly transport?: string | null;
  readonly epoch?: string | null;
  readonly readinessGeneration?: string | null;
  readonly previousEpoch?: string | null;
  readonly previousReadinessGeneration?: string | null;
  readonly reannouncementCount?: number | null;
  readonly peerGeneration?: number | null;
  readonly connection?: string | null;
  readonly ice?: string | null;
  readonly signaling?: string | null;
  readonly dataChannel?: string | null;
  readonly signalR?: string | null;
  readonly recoveryPurpose?: string | null;
  readonly recoveryPhase?: string | null;
  readonly recoveryEligible?: boolean | null;
  readonly deadlineRemainingMs?: number | null;
  readonly passiveRemainingMs?: number | null;
  readonly replacementRemainingMs?: number | null;
  readonly localReady?: boolean | null;
  readonly authoritativeReady?: boolean | null;
  readonly queueState?: string | null;
  readonly queueCount?: number | null;
  readonly queuedCount?: number | null;
  readonly active?: boolean | null;
  readonly pendingAdmission?: boolean | null;
  readonly localPreparationEligible?: boolean | null;
  readonly outgoingEligible?: boolean | null;
  readonly httpStatus?: number | null;
  readonly errorCode?: string | null;
  readonly result?: string | null;
  readonly reason?: string | null;
  readonly elapsedMs?: number | null;
  readonly executionGapMs?: number | null;
  readonly progressBucket?: number | null;
  readonly transferStatus?: string | null;
  readonly transferKind?: string | null;
  readonly direction?: string | null;
  readonly operation?: string | null;
  readonly bindingSource?: string | null;
  readonly eligibilitySource?: string | null;
}

export interface DiagnosticSnapshot extends DiagnosticFields {
  readonly sessionState: string | null;
  readonly role: string | null;
  readonly transport: string | null;
  readonly signalR: string | null;
  readonly recoveryPurpose: string | null;
  readonly recoveryPhase: string | null;
  readonly recoveryEligible: boolean;
  readonly localReady: boolean;
  readonly authoritativeReady: boolean;
}

export interface DiagnosticEligibility {
  readonly available: boolean;
  readonly reasons: readonly DiagnosticReason[];
  readonly localPreparationEligible: boolean;
  readonly outgoingEligible: boolean;
  readonly queueState: string | null;
  readonly queueCount: number;
  readonly queuedCount: number;
  readonly active: boolean;
  readonly pendingAdmission: boolean;
  readonly queueOwned: boolean;
}
export interface SharingEligibilityInput {
  readonly sessionState: string | null;
  readonly approved: boolean;
  readonly reconciliationRequired: boolean;
  readonly transportReady: boolean;
  readonly signalRReady: boolean;
  readonly peerReady: boolean;
  readonly localPreparationEligible: boolean;
  readonly mutationActive: boolean;
  readonly activeTransfer: boolean;
  readonly queueOwned: boolean;
  readonly queueState: string | null;
  readonly queueCount: number;
  readonly queuedCount: number;
  readonly pendingAdmission: boolean;
  readonly admissionCursorReady: boolean;
  readonly contentValid: boolean;
  readonly action: "file" | "text" | "link";
}

export interface DiagnosticEvent {
  readonly sequence: number;
  readonly elapsedMs: number;
  readonly category: DiagnosticCategory;
  readonly name: DiagnosticEventName;
  readonly flow: number | null;
  readonly fields: Readonly<DiagnosticFields>;
}

export interface DiagnosticView {
  readonly snapshot: DiagnosticSnapshot | null;
  readonly eligibility: DiagnosticEligibility | null;
  readonly events: readonly DiagnosticEvent[];
}

const names = new Set<DiagnosticEventName>([
  "picker_opened", "picker_result", "file_drop_received", "file_queue_add_result", "visibility_changed", "page_hidden", "page_shown", "window_focused", "window_blurred", "execution_gap_observed",
  "foreground_reconciliation_started", "foreground_reconciliation_finished", "session_snapshot_changed", "peer_created", "peer_retired",
  "recovery_operation_started", "recovery_operation_finished", "status_read_finished", "replacement_rendezvous",
  "peer_replacement_started", "peer_replacement_finished", "transport_interrupted", "recovery_state_changed", "signalr_state_changed",
  "transfer_subscription_attached", "transfer_subscription_retired", "sharing_eligibility_changed", "sharing_click_received", "sharing_click_handler_entered",
  "queue_start_invoked", "admission_guard_evaluated", "admission_request_started", "admission_response", "admission_result", "admission_reconciled",
  "transfer_requested", "transfer_notification_received", "receiver_accept_started", "authoritative_acceptance_confirmed", "sender_engine_initialized",
  "receiver_engine_initialized", "transfer_start_sent", "transfer_start_received", "receiver_ready_sent", "receiver_ready_received", "binary_send_started",
  "binary_receive_started", "transfer_progress", "transfer_verification_started", "completion_acknowledgement", "outcome_reported", "transfer_terminal_settled",
  "transfer_engine_disposed", "transfer_http_response", "transfer_operation_failed", "transfer_reconciled", "queue_settled", "instrumentation_error",
]);
const phaseNames: Record<DiagnosticEventName, DiagnosticCategory> = {
  picker_opened: "lifecycle", picker_result: "lifecycle", file_drop_received: "queue", file_queue_add_result: "queue", visibility_changed: "lifecycle", page_hidden: "lifecycle", page_shown: "lifecycle",
  window_focused: "lifecycle", window_blurred: "lifecycle", execution_gap_observed: "lifecycle", foreground_reconciliation_started: "lifecycle",
  foreground_reconciliation_finished: "lifecycle", session_snapshot_changed: "session", peer_created: "transport", peer_retired: "transport",
  recovery_operation_started: "recovery", recovery_operation_finished: "recovery", status_read_finished: "recovery", replacement_rendezvous: "recovery",
  peer_replacement_started: "transport", peer_replacement_finished: "transport", transport_interrupted: "transport", recovery_state_changed: "recovery",
  signalr_state_changed: "recovery", transfer_subscription_attached: "transfer", transfer_subscription_retired: "transfer", sharing_eligibility_changed: "sharing",
  sharing_click_received: "sharing", sharing_click_handler_entered: "sharing", queue_start_invoked: "queue", admission_guard_evaluated: "queue",
  admission_request_started: "transfer", admission_response: "transfer", admission_result: "transfer", admission_reconciled: "transfer", transfer_requested: "transfer",
  transfer_notification_received: "transfer", receiver_accept_started: "transfer", authoritative_acceptance_confirmed: "transfer", sender_engine_initialized: "transfer",
  receiver_engine_initialized: "transfer", transfer_start_sent: "transfer", transfer_start_received: "transfer", receiver_ready_sent: "transfer",
  receiver_ready_received: "transfer", binary_send_started: "transfer", binary_receive_started: "transfer", transfer_progress: "transfer",
  transfer_verification_started: "transfer", completion_acknowledgement: "transfer", outcome_reported: "transfer", transfer_terminal_settled: "transfer",
  transfer_engine_disposed: "transfer", transfer_http_response: "transfer", transfer_operation_failed: "transfer", transfer_reconciled: "transfer", queue_settled: "queue", instrumentation_error: "diagnostics",
};
const fieldNames = new Set<keyof DiagnosticFields>([
  "sessionState", "role", "transport", "epoch", "readinessGeneration", "previousEpoch", "previousReadinessGeneration", "reannouncementCount", "peerGeneration", "connection", "ice", "signaling", "dataChannel", "signalR",
  "recoveryPurpose", "recoveryPhase", "recoveryEligible", "deadlineRemainingMs", "passiveRemainingMs", "replacementRemainingMs", "localReady",
  "authoritativeReady", "queueState", "queueCount", "queuedCount", "active", "pendingAdmission", "localPreparationEligible", "outgoingEligible",
  "httpStatus", "errorCode", "result", "reason", "elapsedMs", "executionGapMs", "progressBucket", "transferStatus", "transferKind", "direction", "operation",
  "bindingSource", "eligibilitySource",
]);
const enums: Partial<Record<keyof DiagnosticFields, readonly string[]>> = {
  sessionState: ["WaitingForPeer", "AwaitingApproval", "Connecting", "Connected", "Closed", "Expired", "Failed"],
  role: ["Creator", "Joiner"], transport: ["Unavailable", "Negotiating", "Ready"],
  connection: ["new", "connecting", "connected", "disconnected", "failed", "closed", "unknown"],
  ice: ["new", "checking", "connected", "completed", "disconnected", "failed", "closed", "unknown"],
  signaling: ["stable", "have-local-offer", "have-remote-offer", "have-local-pranswer", "have-remote-pranswer", "closed", "unknown"],
  dataChannel: ["connecting", "open", "closing", "closed", "not_created", "error", "unknown"],
  signalR: ["not_started", "connecting", "transport_connected", "disconnected", "recovery_in_progress", "recovery_exhausted", "failed", "Connected", "Connecting", "Reconnecting", "Disconnected", "unknown"],
  recoveryPurpose: ["Transport", "SignalROnly", "none"],
  recoveryPhase: ["idle", "reconciling", "passive_recovery", "passive", "replacement", "replacement_authorized", "recovered", "exhausted", "cancelled", "terminal", "stale", "command_failed", "unknown"],
  queueState: ["Empty", "Ready", "Starting", "Running", "Paused", "Uncertain", "Finished", "Cancelled", "Invalidated", "unknown"],
  errorCode: ["network", "timeout", "unauthorized", "forbidden", "conflict", "rate_limited", "service_unavailable", "unexpected_response", "unknown"],
  result: ["accepted", "rejected", "uncertain", "completed", "failed", "cancelled", "started", "not_started", "success", "unavailable", "unknown", "added", "duplicates_only", "reconnected", "waiting", "adopted", "stale", "exhausted", "passive_recovery", "replacement_authorized"],
  reason: ["session_not_connected", "permission_not_approved", "reconciliation_required", "transport_not_ready", "signalr_unavailable", "peer_not_ready",
    "transfer_contention", "queue_owned", "queue_empty", "queue_not_ready", "mutation_active", "admission_cursor_missing", "content_invalid",
    "preparation_unavailable", "no_session", "owner_changed", "deadline", "transport_interrupted", "capacity_exhausted", "receiver_rejected",
    "http_error", "native_failure", "connection_failed", "ice_failed", "data_channel_failed", "grace_expired", "visible", "hidden", "pagehide", "pageshow", "focus", "blur", "visibility",
    "attempt_limit", "ticket_budget", "cooldown", "rate_limited", "unauthorized", "terminal", "malformed", "stale_revision", "ambiguous_ticket", "service_unavailable", "owner_changed", "connection_failed", "cancelled", "invalid_owner", "deadline", "backend_exhausted", "stale", "command_failed", "unknown"],
  transferStatus: ["Requested", "Accepted", "Transferring", "Verifying", "Completed", "Rejected", "Cancelled", "Failed", "unknown"],
  transferKind: ["File", "Text", "Link"], direction: ["sender", "receiver"],
  operation: ["admission", "read", "decision", "start", "progress", "verifying", "outcome", "cancel", "current", "transport_recovery", "signalr_recovery", "ticket", "reconcile", "rendezvous",
    "startSignalROnly", "startTransport", "requestReplacementNegotiation", "transportLost", "participantReady"],
  bindingSource: ["previous_peer", "authoritative", "peerless"], eligibilitySource: ["fresh", "cached"],
};

let enabled = false;
let startedAt = 0;
let nextSequence = 0;
let nextFlow = 0;
let events: DiagnosticEvent[] = [];
let snapshot: DiagnosticSnapshot | null = null;
let eligibility: DiagnosticEligibility | null = null;
const listeners = new Set<() => void>();
let cachedView: DiagnosticView = Object.freeze({ snapshot: null, eligibility: null, events: Object.freeze([]) });

function safeNotify(): void { for (const listener of [...listeners]) { try { listener(); } catch { /* Diagnostics subscribers cannot affect application work. */ } } }
function publish(): void {
  cachedView = Object.freeze({ snapshot, eligibility, events: Object.freeze(events.slice()) });
  safeNotify();
}
function safeNow(): number { try { return typeof performance !== "undefined" ? performance.now() : Date.now(); } catch { return Date.now(); } }

export function configureRuntimeDiagnostics(active: boolean): void {
  enabled = active;
  if (active) startedAt = safeNow();
  else { events = []; snapshot = null; eligibility = null; cachedView = Object.freeze({ snapshot: null, eligibility: null, events: Object.freeze([]) }); }
  safeNotify();
}

/** Exact opt-in query activation; diagnostics remain off for every other URL. */
export function configureRuntimeDiagnosticsFromSearch(search: string): boolean {
  try {
    const params = new URLSearchParams(search);
    const values = params.getAll("droplink-diagnostics");
    const active = values.length === 1 && values[0] === "1";
    configureRuntimeDiagnostics(active);
    return active;
  } catch { configureRuntimeDiagnostics(false); return false; }
}

export function isRuntimeDiagnosticsEnabled(): boolean { return enabled; }
export function createDiagnosticFlow(): number | null { if (!enabled) return null; nextFlow = nextFlow >= Number.MAX_SAFE_INTEGER ? 1 : nextFlow + 1; return nextFlow; }

function sanitizeField(key: string, value: unknown): unknown {
  if (!fieldNames.has(key as keyof DiagnosticFields)) return undefined;
  if (value === null) return null;
  const field = key as keyof DiagnosticFields;
  if (["recoveryEligible", "localReady", "authoritativeReady", "active", "pendingAdmission", "localPreparationEligible", "outgoingEligible"].includes(key))
    return typeof value === "boolean" ? value : undefined;
  if (["epoch", "readinessGeneration", "previousEpoch", "previousReadinessGeneration"].includes(key))
    return typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/u.test(value) ? value : undefined;
  if (field === "peerGeneration" || field === "httpStatus" || field === "progressBucket" || field === "reannouncementCount") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
    if (field === "httpStatus") return value >= 100 && value <= 599 ? value : undefined;
    if (field === "progressBucket") return [0, 25, 50, 75, 100].includes(value) ? value : undefined;
    if (field === "reannouncementCount") return value >= 0 && value <= 3 ? value : undefined;
    return value >= 0 ? value : undefined;
  }
  if (["queueCount", "queuedCount", "deadlineRemainingMs", "passiveRemainingMs", "replacementRemainingMs", "elapsedMs", "executionGapMs"].includes(key))
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.trunc(value), 86_400_000) : undefined;
  if (typeof value !== "string") return undefined;
  const allowed = enums[field];
  return allowed?.includes(value) ? value : undefined;
}

export function recordDiagnosticEvent(name: DiagnosticEventName, fields: DiagnosticFields = {}, flow: number | null = null): void {
  if (!enabled || !names.has(name)) return;
  try {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      const safe = sanitizeField(key, value);
      if (safe !== undefined) clean[key] = safe;
    }
    const elapsedMs = Math.max(0, Math.trunc(safeNow() - startedAt));
    const event: DiagnosticEvent = Object.freeze({ sequence: ++nextSequence, elapsedMs, category: phaseNames[name], name,
      flow: typeof flow === "number" && Number.isSafeInteger(flow) && flow > 0 ? flow : null,
      fields: Object.freeze(clean as DiagnosticFields) });
    events = [...events.slice(-(RUNTIME_DIAGNOSTIC_CAPACITY - 1)), event];
    publish();
  } catch { /* Diagnostic failures are intentionally invisible to application flows. */ }
}

export function publishDiagnosticSnapshot(value: DiagnosticSnapshot): void {
  if (!enabled) return;
  try {
    const clean = sanitizeFields(value) as DiagnosticSnapshot;
    if (JSON.stringify(snapshot) === JSON.stringify(clean)) return;
    snapshot = Object.freeze(clean);
    publish();
  } catch { /* Ignore malformed observational data. */ }
}

export function publishDiagnosticEligibility(value: DiagnosticEligibility): void {
  if (!enabled) return;
  try {
    const clean: DiagnosticEligibility = Object.freeze({ available: value.available === true,
      reasons: Object.freeze(value.reasons.filter((reason) => ["session_not_connected", "permission_not_approved", "reconciliation_required", "transport_not_ready",
        "signalr_unavailable", "peer_not_ready", "transfer_contention", "queue_owned", "queue_empty", "queue_not_ready", "mutation_active",
        "admission_cursor_missing", "content_invalid", "preparation_unavailable", "no_session"].includes(reason))),
      localPreparationEligible: value.localPreparationEligible === true, outgoingEligible: value.outgoingEligible === true,
      queueState: sanitizeField("queueState", value.queueState) as string | null ?? null,
      queueCount: safeCount(value.queueCount), queuedCount: safeCount(value.queuedCount), active: value.active === true,
      pendingAdmission: value.pendingAdmission === true, queueOwned: value.queueOwned === true });
    if (JSON.stringify(eligibility) === JSON.stringify(clean)) return;
    eligibility = clean;
    publish();
  } catch { /* Ignore malformed observational data. */ }
}

function safeCount(value: number): number { return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 100) : 0; }
function sanitizeFields(fields: DiagnosticFields): DiagnosticFields {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) { const safe = sanitizeField(key, value); if (safe !== undefined) clean[key] = safe; }
  return clean as DiagnosticFields;
}

export function clearDiagnosticEvents(): void { if (!enabled) return; events = []; publish(); }
export function getDiagnosticView(): DiagnosticView { return cachedView; }
export function subscribeDiagnosticView(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }
export function exportDiagnosticReport(): string {
  try { return JSON.stringify({ generatedAtElapsedMs: Math.max(0, Math.trunc(safeNow() - startedAt)), snapshot, eligibility, events }, null, 2); }
  catch { return "{\"error\":\"diagnostic_export_unavailable\"}"; }
}

export function explainSharingEligibility(input: SharingEligibilityInput): DiagnosticEligibility {
  const reasons: DiagnosticReason[] = [];
  if (!input.sessionState) reasons.push("no_session");
  else if (input.sessionState !== "Connected") reasons.push("session_not_connected");
  if (!input.approved) reasons.push("permission_not_approved");
  if (input.reconciliationRequired) reasons.push("reconciliation_required");
  if (!input.transportReady) reasons.push("transport_not_ready");
  if (!input.signalRReady) reasons.push("signalr_unavailable");
  if (!input.peerReady) reasons.push("peer_not_ready");
  if (!input.localPreparationEligible) reasons.push("preparation_unavailable");
  if (input.mutationActive) reasons.push("mutation_active");
  if (input.activeTransfer) reasons.push("transfer_contention");
  if (input.action !== "file" && input.queueOwned) reasons.push("queue_owned");
  if (input.action === "file" && input.queueCount === 0) reasons.push("queue_empty");
  if (input.action === "file" && input.queueState !== "Ready") reasons.push("queue_not_ready");
  if (input.pendingAdmission) reasons.push("mutation_active");
  if (!input.admissionCursorReady) reasons.push("admission_cursor_missing");
  if (!input.contentValid) reasons.push("content_invalid");
  const uniqueReasons = [...new Set(reasons)];
  return Object.freeze({ available: uniqueReasons.length === 0, reasons: Object.freeze(uniqueReasons),
    localPreparationEligible: input.localPreparationEligible, outgoingEligible: uniqueReasons.length === 0,
    queueState: input.queueState, queueCount: safeCount(input.queueCount), queuedCount: safeCount(input.queuedCount),
    active: input.activeTransfer, pendingAdmission: input.pendingAdmission, queueOwned: input.queueOwned });
}

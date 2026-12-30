import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { TransferSnapshot } from "../model/transferContracts";
import { validateLinkContent, validateTextContent } from "../model/contentValidation";
import type { TransferState } from "../model/transferState";
import { useSession } from "../../session/state/useSession";
import { FileQueuePanel } from "./FileQueuePanel";
import { inspectBrowserCapabilities } from "../../webrtc/model/browserCapabilities";
import { createDiagnosticFlow, explainSharingEligibility, isRuntimeDiagnosticsEnabled, publishDiagnosticEligibility, recordDiagnosticEvent } from "../../diagnostics/runtimeDiagnostics";

export function TransferPanel() {
  const { state, transferState, completedFileOwner, fileQueue, addFilesToQueue, removeQueuedFile, startFileQueue, continueFileQueue,
    cancelRemainingFiles, discardFileQueue, clearFileQueue, reconcileFileQueue, selectTransferText, requestTransfer,
    acceptTransfer, rejectTransfer, cancelTransfer, refreshTransfer, outgoingSharingAvailable = false, localPreparationAvailable = false,
    beginFileSelection, getDiagnosticSnapshot } = useSession();
  useSyncExternalStore(completedFileOwner?.subscribe ?? noopSubscribe, completedFileOwner?.getSnapshot ?? noCompletedFile, completedFileOwner?.getSnapshot ?? noCompletedFile);
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState<"File" | "Text" | "Link">("File");
  const [draft, setDraft] = useState("");
  const contentFieldId = useId();
  const fileSelectionSupported = inspectBrowserCapabilities().fileSelectionSupported;
  const session = state.session;
  const transfer = transferState?.snapshot ?? null;
  const isSender = !!session && transfer?.senderParticipantId === session.participantId;
  const isReceiver = !!session && transfer?.receiverParticipantId === session.participantId;
  const incoming = !!transfer && isReceiver && transfer.status === "Requested";
  const pending = !!transfer && isSender && transfer.status === "Requested";
  const remaining = incoming ? Math.max(0, Math.ceil((Date.parse(transfer.consentDeadline) - now) / 1000)) : null;
  useEffect(() => {
    if (!incoming || remaining === 0) {
      if (incoming && remaining === 0) void refreshTransfer?.();
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [incoming, remaining, refreshTransfer]);

  const terminal = !!transfer && ["Completed", "Rejected", "Cancelled", "Failed"].includes(transfer.status);
  const busy = transferState?.mutation !== undefined && transferState.mutation !== "none";
  const queueSnapshot = fileQueue;
  const queueOwned = !!queueSnapshot && queueSnapshot.status !== "Empty" && queueSnapshot.status !== "Invalidated";
  const diagnosticSnapshot = (() => {
    if (!isRuntimeDiagnosticsEnabled()) return null;
    try { return getDiagnosticSnapshot?.() ?? null; } catch { return null; }
  })();
  const diagnosticEligibility = explainSharingEligibility({ sessionState: session?.status ?? null, approved: session?.permission === "Approved",
    reconciliationRequired: session?.reconciliationRequired ?? false, transportReady: session?.transport?.status === "Ready",
    signalRReady: state.signalR === "transport_connected", peerReady: state.webRtc === "connected" && diagnosticSnapshot?.localReady === true, localPreparationEligible: localPreparationAvailable,
    mutationActive: busy, activeTransfer: !!transfer && !terminal, queueOwned, queueState: queueSnapshot?.status ?? null,
    queueCount: queueSnapshot?.itemCount ?? 0, queuedCount: queueSnapshot?.queuedCount ?? 0,
    pendingAdmission: queueSnapshot?.pendingAdmissionItemId !== null && queueSnapshot?.pendingAdmissionItemId !== undefined,
    admissionCursorReady: typeof transferState?.admissionSequence === "number" && typeof transferState.sessionRevision === "number",
    contentValid: mode === "File" || (mode === "Text" ? validateTextContent(draft).valid : validateLinkContent(draft).valid), action: mode.toLowerCase() as "file" | "text" | "link" });
  const lastEligibility = useRef("");
  useEffect(() => {
    publishDiagnosticEligibility(diagnosticEligibility);
    const key = JSON.stringify(diagnosticEligibility);
    if (key === lastEligibility.current) return;
    lastEligibility.current = key;
    recordDiagnosticEvent("sharing_eligibility_changed", { outgoingEligible: diagnosticEligibility.outgoingEligible,
      localPreparationEligible: diagnosticEligibility.localPreparationEligible, queueState: diagnosticEligibility.queueState,
      queueCount: diagnosticEligibility.queueCount, queuedCount: diagnosticEligibility.queuedCount,
      active: diagnosticEligibility.active, pendingAdmission: diagnosticEligibility.pendingAdmission,
      reason: diagnosticEligibility.reasons[0] ?? "unknown" });
  }, [diagnosticEligibility]);

  if (!session || (session.status !== "Connecting" && session.status !== "Connected") || session.permission !== "Approved") return null;

  const validation = mode === "Text" ? validateTextContent(draft) : mode === "Link" ? validateLinkContent(draft) : null;
  const cancellationPending = transferState?.mutation === "cancel";
  const showFileQueue = !!queueSnapshot && queueSnapshot.status !== "Invalidated" && mode === "File";
  const canRequestTransfer = (!transfer || terminal) && outgoingSharingAvailable;
  const connectionMessage = state.session?.recovery?.status === "Exhausted" || state.signalR === "recovery_exhausted"
    ? "Your session is still active, but automatic recovery has stopped. You can keep preparing content and retry when the session status allows it."
    : "Your session is still active. You can continue preparing files, text and links while the connection is restored.";
  return (
    <section aria-labelledby="transfer-heading" className="dl-transfer-card mx-auto mt-6 max-w-xl rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <h2 id="transfer-heading" className="text-xl font-semibold text-slate-950">Share content</h2>
      {!outgoingSharingAvailable ? <p role="status" className="mt-3 text-sm text-amber-800">{connectionMessage}</p> : null}
      {cancellationPending && transfer && !terminalStatus(transfer.status) ? <p role="status" className="mt-3 text-sm text-slate-700">Cancelling transfer...</p> : null}
      {transferState?.reconciling ? <p role="status" className="mt-3 text-sm text-slate-600">Checking transfer status…</p> : null}
      {transferState?.error ? <p role="alert" className="mt-3 text-sm text-red-700">{transferState.error}</p> : null}
      {terminal ? <p role="status" className="mt-4 text-sm text-slate-700">{terminalMessage(transfer)}</p> : null}
      <div className="mt-4 space-y-3">
        <div aria-label="Content type" className="flex flex-wrap gap-2">{(["File", "Text", "Link"] as const).map((choice) =>
          <button key={choice} type="button" aria-pressed={mode === choice} disabled={!localPreparationAvailable}
            title={queueOwned && choice !== "File" ? "Clear the file batch before starting a separate text or link request." : undefined}
            onClick={() => setMode(choice)}
            className={`rounded-lg border px-3 py-2 text-sm font-semibold ${mode === choice ? "border-blue-700 bg-blue-50 text-blue-800" : "border-slate-300 text-slate-700"}`}>{choice}</button>)}</div>
        {queueOwned ? <p className="text-sm text-[var(--muted)]">You can prepare a text or link draft while files are queued. Clear the file batch before requesting a separate transfer.</p> : null}
        {mode !== "File" ? <>
          <label className="block text-sm font-medium text-slate-700" htmlFor={contentFieldId}>{mode === "Text" ? "Text to share" : "HTTP or HTTPS link"}</label>
          {mode === "Text" ? <textarea id={contentFieldId} aria-invalid={validation?.valid === false}
            aria-describedby={validation?.valid === false ? `${contentFieldId}-help ${contentFieldId}-error` : `${contentFieldId}-help`}
              disabled={!localPreparationAvailable} value={draft} onChange={(event) => setDraft(event.currentTarget.value)} rows={6} maxLength={10_001}
            className="block w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600" /> :
            <input id={contentFieldId} type="url" aria-invalid={validation?.valid === false}
              aria-describedby={validation?.valid === false ? `${contentFieldId}-help ${contentFieldId}-error` : `${contentFieldId}-help`}
              disabled={!localPreparationAvailable} value={draft} onChange={(event) => setDraft(event.currentTarget.value)} maxLength={10_001}
              className="block w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600" />}
          <p id={`${contentFieldId}-help`} className="text-xs text-slate-600">Text size: {draft.length} / 10,000 units · {new TextEncoder().encode(draft).byteLength} / 30,000 bytes</p>
          {validation?.valid === false ? <p id={`${contentFieldId}-error`} role="alert" className="text-sm text-amber-800">{validation.reason === "too_long" ? "Content exceeds the allowed size." : validation.reason === "malformed_unicode" ? "Content contains invalid Unicode." : "Enter a valid absolute HTTP or HTTPS URL."}</p> : null}
        </> : null}
        {mode !== "File" ? <>
        {!canRequestTransfer ? <p className="text-sm text-amber-800">The transfer request is unavailable until the current connection is ready and any active file batch or transfer is settled.</p> : null}
        <button type="button" onClick={() => {
          const flow = createDiagnosticFlow();
          recordDiagnosticEvent("sharing_click_received", { result: "accepted" }, flow);
          recordDiagnosticEvent("sharing_click_handler_entered", { result: "started" }, flow);
          if (!canRequestTransfer || !selectTransferText?.(mode, draft)) {
            recordDiagnosticEvent("admission_guard_evaluated", { result: "not_started", reason: canRequestTransfer ? "preparation_unavailable" : "session_not_connected" }, flow);
            return;
          }
          recordDiagnosticEvent("admission_request_started", { transferKind: mode }, flow);
          void requestTransfer?.().then((accepted) => recordDiagnosticEvent("admission_result", { result: accepted ? "accepted" : "rejected" }, flow),
            () => recordDiagnosticEvent("admission_result", { result: "failed", errorCode: "unknown" }, flow));
        }} disabled={!canRequestTransfer || validation?.valid !== true || !transferState?.localTransportReady || busy || queueOwned ||
          transferState?.admissionSequence === null || transferState?.sessionRevision === null}
          className="w-full rounded-lg bg-blue-700 px-4 py-3 font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50">{busy && transferState?.mutation === "admission" ? "Requesting…" : "Request transfer"}</button>
        </> : null}
      </div>
      {pending ? <div className="mt-4 space-y-3">
        <p role="status" className="text-sm text-slate-700">Waiting for the other participant to respond to your {transfer.metadata.kind.toLowerCase()} request ({formatBytes(transfer.metadata.declaredBytes)}).</p>
        <button type="button" onClick={() => void cancelTransfer?.()} disabled={cancellationPending} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">{cancellationPending ? "Cancelling transfer..." : "Cancel request"}</button>
      </div> : null}
      {incoming ? <IncomingConsent transfer={transfer} remaining={remaining ?? 0} busy={busy} transportReady={outgoingSharingAvailable && !!transferState?.localTransportReady}
        capacityAvailable={transfer.metadata.kind === "File" ? !!completedFileOwner?.canReserve(session.sessionId, transfer.transferId, transfer.metadata.declaredBytes) :
          transfer.metadata.utf16CodeUnits !== null && !!completedFileOwner?.canReserveTextLink(session.sessionId, transfer.transferId, transfer.metadata.kind, transfer.metadata.declaredBytes, transfer.metadata.utf16CodeUnits)}
        onAccept={() => void acceptTransfer?.()} onReject={() => void rejectTransfer?.()} /> : null}
      {transfer && !terminal && !pending && !incoming ? <div className="mt-4 space-y-3">
        {transfer.metadata.kind === "File" && transferState ? <ActiveFileProgress transfer={transfer} transferState={transferState} role={isSender ? "sender" : "receiver"} /> :
          <p className="text-sm text-slate-700">Transfer status: {transfer.status}.</p>}
        <button type="button" onClick={() => void cancelTransfer?.()} disabled={cancellationPending} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">{cancellationPending ? "Cancelling transfer..." : "Cancel transfer"}</button>
      </div> : null}
      {mode === "File" && !fileSelectionSupported ? <p role="status" className="mt-4 text-sm text-amber-800">File selection is unavailable in this browser. Text and link sharing remain available.</p> : null}
      {showFileQueue && queueSnapshot && fileSelectionSupported ? <FileQueuePanel snapshot={queueSnapshot} beginSelection={beginFileSelection ?? (() => null)}
        addFiles={addFilesToQueue ?? (() => ({ kind: "rejected", reason: "stale_binding" }))}
        remove={removeQueuedFile ?? (() => false)} start={startFileQueue ?? (async () => false)} continueQueue={continueFileQueue ?? (async () => false)}
        cancelRemaining={cancelRemainingFiles ?? (() => false)} discard={discardFileQueue ?? (() => false)} clear={clearFileQueue ?? (() => false)}
        reconcile={reconcileFileQueue ?? (async () => false)} disabled={busy || !canRequestTransfer} preparationDisabled={!localPreparationAvailable}
        activeTransferStatus={transfer?.status ?? null} /> : null}
      <button type="button" onClick={() => void refreshTransfer?.()} disabled={transferState?.reconciling} className="mt-4 rounded px-2 py-1 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50">Refresh transfer status</button>
    </section>
  );
}

function ActiveFileProgress({ transfer, transferState, role }: { transfer: TransferSnapshot; transferState: TransferState; role: "sender" | "receiver" }) {
  const local = transferState.localProgress;
  const matching = local?.generation === transferState.generation && local.sessionId === transfer.sessionId && local.transferId === transfer.transferId && local.role === role
    ? local : null;
  const total = transfer.metadata.declaredBytes;
  const rawBytes = matching?.bytes ?? 0;
  const bytes = Number.isFinite(rawBytes) ? Math.max(0, Math.min(total, rawBytes)) : 0;
  const percentage = total === 0 ? (transfer.metadata.kind === "File" && matching?.phase === "finalizing" ? 100 : 0) : safePercentage(bytes, total);
  const fileName = transfer.metadata.kind === "File" ? transfer.metadata.fileName ?? "File" : transfer.metadata.kind;
  const noun = transfer.metadata.kind === "File" ? "file" : transfer.metadata.kind.toLowerCase();
  const phase = role === "sender"
    ? matching?.phase === "finalizing" ? "All bytes sent. Waiting for receiver confirmation…"
      : matching?.phase === "transferring" ? `Sending ${noun}…` : "Waiting for receiver."
    : matching?.phase === "finalizing" || transfer.status === "Verifying" ? "Finalizing transfer…"
      : matching?.phase === "transferring" ? `Receiving ${noun}…` : `Waiting for ${noun}.`;
  return <div className="space-y-3">
    <div>
      <h3 className="break-words text-sm font-semibold text-slate-900">{fileName}</h3>
      <p className="mt-1 text-sm text-slate-600">{formatBytes(total)} · {phase}</p>
    </div>
    <div role="progressbar" aria-label={`${fileName} transfer progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}
      className="h-3 w-full overflow-hidden rounded-full bg-slate-200">
      <div className="h-full rounded-full bg-blue-700 transition-[width] duration-150 motion-reduce:transition-none" style={{ width: `${percentage}%` }} />
    </div>
    <p className="text-sm tabular-nums text-slate-700">{percentage}% · {formatExactBytes(bytes)} of {formatExactBytes(total)}</p>
    {role === "sender" ? <p className="text-xs text-slate-600">Locally sent: {formatExactBytes(bytes)}. Local send progress does not confirm delivery.</p> :
      <p className="text-xs text-slate-600">Validated on this device: {formatExactBytes(bytes)}.</p>}
    <p className="text-xs text-slate-600">The receiver has reported {formatExactBytes(transfer.receivedBytes)} received.</p>
    {role === "receiver" && (matching?.phase === "finalizing" || transfer.status === "Verifying") ?
      <p className="text-sm text-slate-700">{transfer.metadata.kind === "File" ? "The file is assembled. Waiting for successful transfer completion to be confirmed." : `The ${noun} is assembled and validated locally. Waiting for successful transfer completion to be confirmed.`}</p> : null}
  </div>;
}

function IncomingConsent({ transfer, remaining, busy, transportReady, capacityAvailable, onAccept, onReject }: { transfer: TransferSnapshot; remaining: number; busy: boolean;
  transportReady: boolean; capacityAvailable: boolean; onAccept(): void; onReject(): void }) {
  return <div className="mt-4 space-y-3 rounded-lg border border-blue-200 bg-blue-50 p-4">
    <h3 className="font-semibold text-slate-950">Incoming {transfer.metadata.kind.toLowerCase()} request</h3>
    <p className="break-words text-sm text-slate-700">{transfer.metadata.kind === "File" ? transfer.metadata.fileName ?? "File" : transfer.metadata.kind} · {formatBytes(transfer.metadata.declaredBytes)}</p>
    <p className="text-sm text-slate-700">{remaining > 0 ? `Respond within ${remaining} seconds.` : "This request may have expired. Checking with the session…"}</p>
    {!capacityAvailable ? <p role="status" className="text-sm text-amber-800">This item exceeds the space currently available. Remove previously received items or ask the sender to try a smaller item. Removing items may not make every item fit.</p> : null}
    {!transportReady ? <p role="status" className="text-sm text-amber-800">Accepting requires the session, peer connection, and live control channel to be ready. The request remains pending while you wait.</p> : null}
    <div className="flex flex-wrap gap-3">
      <button type="button" onClick={onAccept} disabled={busy || remaining === 0 || !capacityAvailable || !transportReady} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white hover:bg-blue-800 disabled:opacity-50">Accept request</button>
      <button type="button" onClick={onReject} disabled={busy || remaining === 0} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-white disabled:opacity-50">Reject request</button>
    </div>
  </div>;
}
function noopSubscribe(): () => void { return () => undefined; }
function noCompletedFile() { return null; }

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return formatExactBytes(bytes);
  return bytes < 1_048_576 ? `${(bytes / 1_024).toFixed(1)} KiB` : `${(bytes / 1_048_576).toFixed(1)} MiB`;
}
function formatExactBytes(bytes: number): string {
  const exact = Math.max(0, Math.trunc(bytes));
  return `${exact.toLocaleString()} byte${exact === 1 ? "" : "s"}`;
}
function safePercentage(bytes: number, total: number): number {
  if (!Number.isFinite(bytes) || !Number.isFinite(total) || total <= 0) return 0;
  const value = Math.floor((bytes / total) * 100);
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}
function terminalMessage(transfer: TransferSnapshot): string {
  switch (transfer.status) {
    case "Completed": return "The transfer was reported complete.";
    case "Rejected": return "The request was declined.";
    case "Cancelled": return "The transfer was cancelled.";
    case "Failed": return transfer.terminalReason === "transport_interrupted"
      ? "The connection was interrupted and this transfer did not complete. Your selected content remains available as a draft; review the connection before making a new request."
      : "The transfer could not be completed.";
    default: return "";
  }
}
function terminalStatus(status: TransferSnapshot["status"]): boolean { return ["Completed", "Rejected", "Cancelled", "Failed"].includes(status); }

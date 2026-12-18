import { useEffect, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { isValidFileName, type TransferSnapshot } from "../model/transferContracts";
import { validateLinkContent, validateTextContent } from "../model/contentValidation";
import type { TransferState } from "../model/transferState";
import { useSession } from "../../session/state/useSession";

export function TransferPanel() {
  const { state, transferState, completedFileOwner, selectTransferFile, selectTransferText, requestTransfer, acceptTransfer, rejectTransfer, cancelTransfer, refreshTransfer } = useSession();
  useSyncExternalStore(completedFileOwner?.subscribe ?? noopSubscribe, completedFileOwner?.getSnapshot ?? noCompletedFile, completedFileOwner?.getSnapshot ?? noCompletedFile);
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState<"File" | "Text" | "Link">("File");
  const [draft, setDraft] = useState("");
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

  if (!session || session.status !== "Connected" || session.permission !== "Approved") return null;

  const selected = transferState?.selectedFile;
  const validation = mode === "Text" ? validateTextContent(draft) : mode === "Link" ? validateLinkContent(draft) : null;
  const busy = transferState?.mutation !== undefined && transferState.mutation !== "none";
  const cancellationPending = transferState?.mutation === "cancel";
  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.item(0) ?? null;
    if (file && !isValidFileName(file.name)) { selectTransferFile?.(file); event.currentTarget.value = ""; return; }
    selectTransferFile?.(file);
    event.currentTarget.value = "";
  };
  const terminal = transfer && ["Completed", "Rejected", "Cancelled", "Failed"].includes(transfer.status);
  return (
    <section aria-labelledby="transfer-heading" className="mx-auto mt-6 max-w-xl rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <h2 id="transfer-heading" className="text-xl font-semibold text-slate-950">Share content</h2>
      {cancellationPending && transfer && !terminalStatus(transfer.status) ? <p role="status" className="mt-3 text-sm text-slate-700">Cancelling transfer...</p> : null}
      {transferState?.reconciling ? <p role="status" className="mt-3 text-sm text-slate-600">Checking transfer status…</p> : null}
      {transferState?.error ? <p role="alert" className="mt-3 text-sm text-red-700">{transferState.error}</p> : null}
      {transferState?.diagnostic ? <p className="mt-1 text-xs text-slate-500">
        Request {transferState.diagnostic.requestCategory}; {transferState.diagnostic.status === null ? "no HTTP status" : `HTTP ${transferState.diagnostic.status}`}
        {transferState.diagnostic.code ? `; code ${transferState.diagnostic.code}` : ""}
        {transferState.diagnostic.retryAfterMs !== null ? `; Retry-After about ${Math.max(1, Math.ceil(transferState.diagnostic.retryAfterMs / 1000))} seconds` : ""}.
      </p> : null}
      {!transfer || terminal ? <div className="mt-4 space-y-3">
        {terminal ? <p role="status" className="text-sm text-slate-700">{terminalMessage(transfer)}</p> : null}
        <div aria-label="Content type" className="flex flex-wrap gap-2">{(["File", "Text", "Link"] as const).map((choice) =>
          <button key={choice} type="button" aria-pressed={mode === choice} disabled={busy} onClick={() => { setMode(choice); selectTransferFile?.(null); }}
            className={`rounded-lg border px-3 py-2 text-sm font-semibold ${mode === choice ? "border-blue-700 bg-blue-50 text-blue-800" : "border-slate-300 text-slate-700"}`}>{choice}</button>)}</div>
        {mode === "File" ? <>
        <label className="block text-sm font-medium text-slate-700" htmlFor="transfer-file">Choose one file</label>
        <input id="transfer-file" type="file" disabled={busy} onChange={handleFile} className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-blue-50 file:px-4 file:py-2 file:font-semibold file:text-blue-700" />
        {selected ? <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 p-3">
          <p className="min-w-0 break-words text-sm text-slate-800">{selected.name} <span className="text-slate-500">({formatBytes(selected.size)})</span></p>
          <button type="button" onClick={() => selectTransferFile?.(null)} disabled={busy} className="shrink-0 rounded px-2 py-1 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50">Remove file</button>
        </div> : null}
        </> : <>
          <label className="block text-sm font-medium text-slate-700" htmlFor="transfer-text">{mode === "Text" ? "Text to share" : "HTTP or HTTPS link"}</label>
          {mode === "Text" ? <textarea id="transfer-text" disabled={busy} value={draft} onChange={(event) => setDraft(event.currentTarget.value)} rows={6} maxLength={10_001}
            className="block w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600" /> :
            <input id="transfer-text" type="url" disabled={busy} value={draft} onChange={(event) => setDraft(event.currentTarget.value)} maxLength={10_001}
              className="block w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600" />}
          <p className="text-xs text-slate-600">{draft.length} / 10,000 UTF-16 code units · {new TextEncoder().encode(draft).byteLength} / 30,000 UTF-8 bytes</p>
          {validation?.valid === false ? <p role="alert" className="text-sm text-amber-800">{validation.reason === "too_long" ? "Content exceeds the allowed size." : validation.reason === "malformed_unicode" ? "Content contains invalid Unicode." : "Enter a valid absolute HTTP or HTTPS URL."}</p> : null}
        </>}
        {transferState?.localTransportReady ? null : <p className="text-sm text-amber-800">The peer connection is not ready for a new request.</p>}
        <button type="button" onClick={() => { if (mode !== "File" && !selectTransferText?.(mode, draft)) return; void requestTransfer?.(); }} disabled={(mode === "File" ? !selected : validation?.valid !== true) || !transferState?.localTransportReady || busy ||
          transferState?.admissionSequence === null || transferState?.sessionRevision === null}
          className="w-full rounded-lg bg-blue-700 px-4 py-3 font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50">{busy && transferState?.mutation === "admission" ? "Requesting…" : "Request transfer"}</button>
      </div> : null}
      {pending ? <div className="mt-4 space-y-3">
        <p role="status" className="text-sm text-slate-700">Waiting for the other participant to respond to your {transfer.metadata.kind.toLowerCase()} request ({formatBytes(transfer.metadata.declaredBytes)}).</p>
        <button type="button" onClick={() => void cancelTransfer?.()} disabled={cancellationPending} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">{cancellationPending ? "Cancelling transfer..." : "Cancel request"}</button>
      </div> : null}
      {incoming ? <IncomingConsent transfer={transfer} remaining={remaining ?? 0} busy={busy}
        capacityAvailable={transfer.metadata.kind === "File" ? !!completedFileOwner?.canReserve(session.sessionId, transfer.transferId, transfer.metadata.declaredBytes) :
          transfer.metadata.utf16CodeUnits !== null && !!completedFileOwner?.canReserveTextLink(session.sessionId, transfer.transferId, transfer.metadata.kind, transfer.metadata.declaredBytes, transfer.metadata.utf16CodeUnits)}
        onAccept={() => void acceptTransfer?.()} onReject={() => void rejectTransfer?.()} /> : null}
      {transfer && !terminal && !pending && !incoming ? <div className="mt-4 space-y-3">
        {transfer.metadata.kind === "File" && transferState ? <ActiveFileProgress transfer={transfer} transferState={transferState} role={isSender ? "sender" : "receiver"} /> :
          <p className="text-sm text-slate-700">Transfer status: {transfer.status}.</p>}
        <button type="button" onClick={() => void cancelTransfer?.()} disabled={cancellationPending} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50">{cancellationPending ? "Cancelling transfer..." : "Cancel transfer"}</button>
      </div> : null}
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
    <p className="text-xs text-slate-600">Backend snapshot: receiver-reported {formatExactBytes(transfer.receivedBytes)}.</p>
    {role === "receiver" && (matching?.phase === "finalizing" || transfer.status === "Verifying") ?
      <p className="text-sm text-slate-700">{transfer.metadata.kind === "File" ? "The file is assembled. Waiting for successful transfer completion to be confirmed." : `The ${noun} is assembled and validated locally. Waiting for successful transfer completion to be confirmed.`}</p> : null}
  </div>;
}

function IncomingConsent({ transfer, remaining, busy, capacityAvailable, onAccept, onReject }: { transfer: TransferSnapshot; remaining: number; busy: boolean; capacityAvailable: boolean; onAccept(): void; onReject(): void }) {
  return <div className="mt-4 space-y-3 rounded-lg border border-blue-200 bg-blue-50 p-4">
    <h3 className="font-semibold text-slate-950">Incoming {transfer.metadata.kind.toLowerCase()} request</h3>
    <p className="break-words text-sm text-slate-700">{transfer.metadata.kind === "File" ? transfer.metadata.fileName ?? "File" : `${transfer.metadata.utf16CodeUnits ?? 0} UTF-16 code units`} · {formatBytes(transfer.metadata.declaredBytes)}</p>
    <p className="text-sm text-slate-700">{remaining > 0 ? `Respond within ${remaining} seconds.` : "This request may have expired. Checking with the session…"}</p>
    {!capacityAvailable ? <p role="status" className="text-sm text-amber-800">There is not enough {transfer.metadata.kind === "File" ? "received-file capacity for this file" : "received-content capacity for this item"}. Remove retained content to make room.</p> : null}
    <div className="flex flex-wrap gap-3">
      <button type="button" onClick={onAccept} disabled={busy || remaining === 0 || !capacityAvailable} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white hover:bg-blue-800 disabled:opacity-50">Accept request</button>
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
    case "Failed": return "The transfer could not be completed.";
    default: return "";
  }
}
function terminalStatus(status: TransferSnapshot["status"]): boolean { return ["Completed", "Rejected", "Cancelled", "Failed"].includes(status); }

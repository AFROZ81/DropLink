import { useState } from "react";
import type { SessionRealtimeStatus } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { sessionErrorMessage } from "../components/sessionErrorMessage";

interface PeerApprovalProps {
  expectedParticipantId: string;
  isCurrentRequest: boolean;
  signalR: SessionRealtimeStatus;
  operationPending: boolean;
}
const participantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function PeerApproval({ expectedParticipantId, isCurrentRequest, signalR, operationPending }: PeerApprovalProps) {
  const { state, approvePending, rejectPending, close, refreshStatus } = useSession();
  const [activeAction, setActiveAction] = useState<"approve" | "reject" | "close" | "refresh" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const permitted = isCurrentRequest && participantIdPattern.test(expectedParticipantId);
  const busy = activeAction !== null || operationPending;

  async function run(kind: "approve" | "reject" | "close" | "refresh") {
    if (!permitted || busy) return;
    setActiveAction(kind);
    setActionError(null);
    try {
      const succeeded = kind === "approve"
        ? await approvePending(expectedParticipantId)
        : kind === "reject"
          ? await rejectPending(expectedParticipantId)
          : kind === "close"
            ? await close()
            : await refreshStatus();
      if (!succeeded) setActionError(kind === "refresh"
        ? "Could not refresh session status. Try again."
        : "This request may have changed. Refresh session status before trying again.");
    } finally { setActiveAction(null); }
  }

  if (!permitted) return null;

  return (
    <section aria-labelledby="peer-approval-title" className="dl-session-card mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      <p className="text-sm font-semibold uppercase tracking-wide text-blue-800">Pairing request</p>
      <h2 id="peer-approval-title" tabIndex={-1} data-session-focus className="mt-2 text-xl font-semibold text-slate-950">Someone entered your pairing code</h2>
      <p role="status" aria-live="polite" aria-atomic="true" className="mt-2 text-sm leading-6 text-slate-600">Approve this request only if you intend to connect another device. The participant has not been independently identified.</p>
      {signalR === "failed" || signalR === "disconnected" ? <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-950">Live updates are unavailable. You can still refresh session status before deciding.</p> : null}
      {state.error && sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)
        ? <p role="alert" className="mt-4 text-sm leading-6 text-red-800">{sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)}</p>
        : actionError ? <p role="alert" className="mt-4 text-sm leading-6 text-red-800">{actionError}</p> : null}
      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <button type="button" onClick={() => void run("approve")} disabled={busy} className="min-h-11 rounded-lg bg-blue-700 px-4 py-2.5 font-semibold text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">{activeAction === "approve" ? "Approving…" : "Approve connection"}</button>
        <button type="button" onClick={() => void run("reject")} disabled={busy} className="min-h-11 rounded-lg border border-red-300 bg-white px-4 py-2.5 font-semibold text-red-800 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-wait disabled:opacity-60">{activeAction === "reject" ? "Rejecting…" : "Reject request"}</button>
        <button type="button" onClick={() => void run("close")} disabled={busy} className="min-h-11 rounded-lg border border-slate-300 bg-white px-4 py-2.5 font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">{activeAction === "close" ? "Closing…" : "Close session"}</button>
        <button type="button" onClick={() => void run("refresh")} disabled={busy} className="min-h-11 rounded-lg border border-slate-300 bg-white px-4 py-2.5 font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">{activeAction === "refresh" ? "Refreshing…" : "Refresh status"}</button>
      </div>
    </section>
  );
}

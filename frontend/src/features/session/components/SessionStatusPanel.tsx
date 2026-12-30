import { useState } from "react";
import type { SessionState } from "../model/sessionState";
import type { RecoveryCycleStatusResponse, SessionStatus } from "../model/sessionContracts";
import { useSession } from "../state/useSession";
import { sessionErrorMessage } from "./sessionErrorMessage";

const statusCopy = {
  Connecting: { title: "Preparing the connection", detail: "The creator approved the request. Peer connection setup is not yet confirmed." },
  Connected: { title: "Session connected", detail: "Both participants reported connection readiness." },
  Closed: { title: "Session closed", detail: "This session has ended." },
  Expired: { title: "Session expired", detail: "This session is no longer available." },
  Failed: { title: "Session ended", detail: "This session could not continue. Start a new session to try again." },
} as const;

export function SessionStatusPanel({ state, onRetryConnection }: { state: SessionState; onRetryConnection?: () => Promise<boolean> }) {
  const { refreshStatus, reconnectRealtime, close, reset } = useSession();
  const session = state.session;
  const [working, setWorking] = useState<"refresh" | "reconnect" | "retry" | "close" | null>(null);
  const terminal = session?.terminalStatus ?? null;
  const needsLocalRecovery = !terminal && (state.webRtc === "temporarily_interrupted" || state.webRtc === "failed" || state.webRtc === "terminated");
  const canCloseSession = session?.permission === "Approved";
  const canEndHealthySession = session?.status === "Connected" && canCloseSession && state.webRtc === "connected";
  const transportReady = session?.transport?.status === "Ready";
  const sharingReady = session?.status === "Connected" && session.permission === "Approved" && !session.reconciliationRequired &&
    transportReady && state.webRtc === "connected" && state.signalR === "transport_connected";
  // Retry performs a fresh authenticated status read before any recovery command.
  const canCheckRetry = session?.status === "Connected" && session.permission === "Approved";
  const copy = statusCopyFor(session?.status ?? null, state.webRtc, state.signalR, transportReady, sharingReady, session?.recovery?.status ?? null,
    session?.recoveryRetryEligible === true);
  async function run(kind: "refresh" | "reconnect" | "retry" | "close") {
    if (working) return;
    setWorking(kind);
    try {
      if (kind === "refresh") await refreshStatus();
      else if (kind === "reconnect") await reconnectRealtime();
      else if (kind === "retry") await onRetryConnection?.();
      else await close();
    }
    finally { setWorking(null); }
  }

  return (
    <section aria-labelledby="session-status-title" className="dl-session-card mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      {session?.reconciliationRequired || session?.status === null ? <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">Checking session status</h2>
        <p role="status" className="mt-2 text-sm leading-6 text-slate-600">Session details are not confirmed yet. Refresh to reconcile with the server.</p>
        {session?.status === "Connected" && session.permission === "Approved" && onRetryConnection ? <button type="button" onClick={() => void run("retry")}
          disabled={working !== null} className="mt-5 min-h-11 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">
          {working === "retry" ? "Retrying connectionâ€¦" : "Retry connection"}</button> : null}
        <button type="button" onClick={() => void run("refresh")} disabled={working !== null || state.pendingOperations.length > 0} className="mt-5 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{working === "refresh" ? "Refreshing…" : "Refresh status"}</button>
      </> : terminal ? <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">{statusCopy[terminal].title}</h2>
        <p role="status" className="mt-2 text-sm leading-6 text-slate-600">{statusCopy[terminal].detail}</p>
        <button type="button" onClick={reset} className="mt-5 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">Return to start</button>
      </> : <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">{copy?.title ?? "Session status"}</h2>
        <div className="dl-connection-visual" aria-hidden="true"><svg viewBox="0 0 180 64"><rect x="8" y="12" width="42" height="40" rx="10"/><rect x="130" y="12" width="42" height="40" rx="10"/><path d="M58 32h64m-12-9 12 9-12 9"/><circle cx="90" cy="32" r="4"/></svg></div>
        <p role="status" aria-live="polite" className="mt-2 text-sm leading-6 text-slate-600">{copy?.detail ?? "The server is checking the current session state."}</p>
        {state.statusRead === "checking" ? <p role="status" aria-live="polite" className="mt-2 text-sm text-slate-600">Refreshing current session statusâ€¦</p> : null}
        {state.statusRead === "failed" ? <p role="alert" className="mt-2 text-sm text-amber-800">Session status could not be refreshed. Your last confirmed state is shown; use Refresh status to check again.</p> : null}
        <p className="mt-3 text-sm text-slate-600">Session: {session?.status ?? "Status unavailable"}</p>
        <p className="mt-1 text-sm text-slate-600">Peer connection: {webRtcDescription(state.webRtc)}</p>
        <p className="mt-1 text-sm text-slate-600">Live updates: {signalRDescription(state.signalR)}</p>
        {state.signalR === "failed" || state.signalR === "disconnected" || state.signalR === "recovery_exhausted" ? <>
          <p className="mt-3 text-sm leading-6 text-amber-900">Live updates are unavailable. This does not confirm peer connectivity or invalidate the session.</p>
          {state.signalRRecoveryResult?.kind === "exhausted" ? <p role="status" className="mt-2 text-sm leading-6 text-slate-600">{signalRRecoveryExplanation(state.signalRRecoveryResult.reason)}</p> : null}
          <button type="button" onClick={() => void run("reconnect")} disabled={working !== null} className="mt-4 min-h-11 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{working === "reconnect" ? "Reconnecting…" : "Reconnect live updates"}</button>
        </> : null}
        {needsLocalRecovery && canCheckRetry && onRetryConnection ? <button type="button" onClick={() => void run("retry")} disabled={working !== null}
          className="mt-4 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">
          {working === "retry" ? "Retrying connection…" : "Retry connection"}</button> : null}
        <button type="button" onClick={() => void run("refresh")} disabled={working !== null || state.pendingOperations.length > 0} className="ml-3 mt-4 min-h-11 rounded-lg px-3 py-2 font-semibold text-blue-800 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">Refresh status</button>
        {canEndHealthySession ? <button type="button" onClick={() => void run("close")} disabled={working !== null || state.pendingOperations.length > 0} className="ml-3 mt-4 min-h-11 rounded-lg bg-red-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:opacity-60">{working === "close" ? "Ending session…" : "End session"}</button> : null}
      </>}
      {needsLocalRecovery ? <div className="mt-5 border-t border-slate-200 pt-4">
        {canCloseSession ? <button type="button" onClick={() => void run("close")} disabled={working !== null || state.pendingOperations.length > 0} className="min-h-11 rounded-lg bg-red-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:opacity-60">{working === "close" ? "Ending session…" : "End session"}</button> : null}
        <button type="button" onClick={reset} disabled={working !== null || state.pendingOperations.length > 0} className="ml-3 min-h-11 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">Reset this interface</button>
        <p className="mt-2 text-sm leading-6 text-slate-600">Resetting clears this browser’s session state. It does not confirm that the server closed the session.</p>
      </div> : null}
      {state.error && sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)
        ? <p role="alert" className="mt-4 text-sm text-red-700">{sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)}</p>
        : null}
    </section>
  );
}

function signalRDescription(status: SessionState["signalR"]): string {
  switch (status) {
    case "not_started": return "Not started";
    case "connecting": return "Connecting";
    case "recovery_in_progress": return "Connecting";
    case "recovery_exhausted": return "Unavailable";
    case "transport_connected": return "Live updates connected; peer connectivity is separate";
    case "disconnected": return "Disconnected";
    case "failed": return "Unavailable";
  }
}

function statusCopyFor(status: SessionStatus | null, webRtc: SessionState["webRtc"], signalR: SessionState["signalR"],
  transportReady: boolean, sharingReady: boolean, recoveryStatus: RecoveryCycleStatusResponse["status"] | null, backendRetryEligible: boolean): { title: string; detail: string } | null {
  switch (status) {
    case "Connecting": return statusCopy.Connecting;
    case "Connected": return sharingReady
      ? { title: "Connected — Ready to share", detail: "Your session and peer connection are ready." }
      : recoveryStatus === "Active" || signalR === "recovery_in_progress"
        ? { title: "Reconnecting…", detail: "Automatic recovery is in progress. Your session remains active." }
        : recoveryStatus === "Exhausted"
          ? backendRetryEligible
            ? { title: "Connection interrupted", detail: "Automatic recovery ended. You can retry the connection; your session remains active." }
            : { title: "Connection interrupted", detail: "Automatic recovery ended. Refresh status or retry to check whether the server permits another attempt; your session remains active." }
        : webRtc === "temporarily_interrupted"
          ? { title: "Connection interrupted", detail: "The peer connection is temporarily interrupted. Your session remains active." }
          : webRtc === "failed"
            ? { title: "Connection interrupted", detail: "Automatic recovery could not restore the connection. Your session remains active." }
          : signalR !== "transport_connected"
            ? { title: "Control connection unavailable", detail: "Your session remains active. Live updates are unavailable, so sharing is paused." }
            : transportReady && webRtc === "connected"
            ? { title: "Connection restored", detail: "The peer connection is ready; confirming the live control connection before sharing." }
            : { title: "Reconnecting…", detail: "Your session is still active while the connection is checked." };
    case "Closed": return statusCopy.Closed;
    case "Expired": return statusCopy.Expired;
    case "Failed": return statusCopy.Failed;
    default: return null;
  }
}

function webRtcDescription(status: SessionState["webRtc"]): string {
  switch (status) {
    case "not_started": return "Not started";
    case "waiting_for_approval": return "Waiting for approval";
    case "establishing": return "Establishing peer connection";
    case "negotiating": return "Negotiating connection";
    case "opening_data_channel": return "Opening data channel";
    case "local_ready": return "Ready locally; reporting to the session";
    case "awaiting_peer_confirmation": return "Locally ready; awaiting peer confirmation";
    case "connected": return "Peer connection and data channel are locally ready";
    case "temporarily_interrupted": return "Peer connection is temporarily interrupted";
    case "failed": return "Peer connection is unavailable; the logical session may remain active";
    case "terminated": return "Connection terminated";
  }
}

function signalRRecoveryExplanation(reason: Extract<NonNullable<SessionState["signalRRecoveryResult"]>, { kind: "exhausted" }> ["reason"]): string {
  switch (reason) {
    case "attempt_limit": return "This browser reached its bounded reconnect attempt limit. A later explicit retry can check current server eligibility.";
    case "ticket_budget": return "The server reports that this recovery cycle has no connection-ticket issuances remaining.";
    case "cooldown": return "The server recovery cooldown is active. Refresh status before retrying.";
    case "deadline": return "The authoritative recovery deadline has passed. Refresh status to check whether another attempt is permitted.";
    case "cancelled": return "The reconnect attempt was cancelled.";
    case "terminal": return "The server reports that this session has ended.";
    case "unauthorized": return "The server did not authorize this reconnect attempt.";
    case "rate_limited": return "The reconnect request was rate limited. Wait before trying again.";
    case "owner_changed": return "The session changed while reconnecting. Refresh status before taking another action.";
    case "connection_failed": return "The live connection did not complete, but this does not by itself end the logical session.";
    case "malformed": return "The server response could not be safely verified. Refresh status before retrying.";
    case "stale_revision": return "The session changed during reconnect. Refresh status before retrying.";
    case "ambiguous_ticket": return "A connection-ticket result was unclear. It was not reused; refresh status before retrying.";
    case "service_unavailable": return "The reconnect service is temporarily unavailable. Refresh status before retrying.";
  }
}

import { useState } from "react";
import type { SessionState } from "../model/sessionState";
import type { SessionStatus } from "../model/sessionContracts";
import { useSession } from "../state/useSession";
import { sessionErrorMessage } from "./sessionErrorMessage";

const statusCopy = {
  Connecting: { title: "Preparing the connection", detail: "The creator approved the request. Peer connection setup is not yet confirmed." },
  Connected: { title: "Session connected", detail: "Both participants reported connection readiness." },
  Closed: { title: "Session closed", detail: "This session has ended." },
  Expired: { title: "Session expired", detail: "This session is no longer available." },
  Failed: { title: "Session ended", detail: "This session could not continue. Start a new session to try again." },
} as const;

export function SessionStatusPanel({ state }: { state: SessionState }) {
  const { refreshStatus, reconnectRealtime, close, reset } = useSession();
  const session = state.session;
  const [working, setWorking] = useState<"refresh" | "reconnect" | "close" | null>(null);
  const terminal = session?.terminalStatus ?? null;
  const needsLocalRecovery = !terminal && (state.webRtc === "temporarily_interrupted" || state.webRtc === "failed" || state.webRtc === "terminated");
  const canCloseSession = session?.permission === "Approved";
  const canEndHealthySession = session?.status === "Connected" && canCloseSession && state.webRtc === "connected";
  const copy = statusCopyFor(session?.status ?? null, state.webRtc);

  async function run(kind: "refresh" | "reconnect" | "close") {
    if (working) return;
    setWorking(kind);
    try {
      if (kind === "refresh") await refreshStatus();
      else if (kind === "reconnect") await reconnectRealtime();
      else await close();
    }
    finally { setWorking(null); }
  }

  return (
    <section aria-labelledby="session-status-title" className="dl-session-card mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      {session?.reconciliationRequired || session?.status === null ? <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">Checking session status</h2>
        <p role="status" className="mt-2 text-sm leading-6 text-slate-600">Session details are not confirmed yet. Refresh to reconcile with the server.</p>
        <button type="button" onClick={() => void run("refresh")} disabled={working !== null || state.pendingOperations.length > 0} className="mt-5 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{working === "refresh" ? "Refreshing…" : "Refresh status"}</button>
      </> : terminal ? <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">{statusCopy[terminal].title}</h2>
        <p role="status" className="mt-2 text-sm leading-6 text-slate-600">{statusCopy[terminal].detail}</p>
        <button type="button" onClick={reset} className="mt-5 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">Return to start</button>
      </> : <>
        <h2 id="session-status-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">{copy?.title ?? "Session status"}</h2>
        <div className="dl-connection-visual" aria-hidden="true"><svg viewBox="0 0 180 64"><rect x="8" y="12" width="42" height="40" rx="10"/><rect x="130" y="12" width="42" height="40" rx="10"/><path d="M58 32h64m-12-9 12 9-12 9"/><circle cx="90" cy="32" r="4"/></svg></div>
        <p role="status" aria-live="polite" className="mt-2 text-sm leading-6 text-slate-600">{copy?.detail ?? "The server is checking the current session state."}</p>
        <p className="mt-3 text-sm text-slate-600">Session: {session?.status ?? "Status unavailable"}</p>
        <p className="mt-1 text-sm text-slate-600">Peer connection: {webRtcDescription(state.webRtc)}</p>
        <p className="mt-1 text-sm text-slate-600">Live updates: {signalRDescription(state.signalR)}</p>
        {state.signalR === "failed" || state.signalR === "disconnected" ? <>
          <p className="mt-3 text-sm leading-6 text-amber-900">Live updates are unavailable. This does not confirm peer connectivity or invalidate the session.</p>
          <button type="button" onClick={() => void run("reconnect")} disabled={working !== null} className="mt-4 min-h-11 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{working === "reconnect" ? "Reconnecting…" : "Reconnect live updates"}</button>
        </> : null}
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
    case "transport_connected": return "Live updates connected; peer connectivity is separate";
    case "disconnected": return "Disconnected";
    case "failed": return "Unavailable";
  }
}

function statusCopyFor(status: SessionStatus | null, webRtc: SessionState["webRtc"]): { title: string; detail: string } | null {
  switch (status) {
    case "Connecting": return statusCopy.Connecting;
    case "Connected": return webRtc !== "connected"
      ? { title: "Session reported connected", detail: "The server records both readiness reports, but this browser does not currently have a healthy peer connection." }
      : statusCopy.Connected;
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
    case "temporarily_interrupted": return "Temporarily interrupted; no automatic reconnection is attempted";
    case "failed": return "Connection failed; start a new session";
    case "terminated": return "Connection terminated";
  }
}

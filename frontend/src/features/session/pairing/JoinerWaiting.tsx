import { useState } from "react";
import type { SessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { sessionErrorMessage } from "../components/sessionErrorMessage";

export function JoinerWaiting({ state }: { state: SessionState }) {
  const { withdraw, refreshStatus, reconnectRealtime } = useSession();
  const [pending, setPending] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState(false);
  async function handleWithdraw() {
    if (pending) return;
    setPending(true);
    setError(false);
    try { if (!(await withdraw())) setError(true); }
    finally { setPending(false); }
  }

  return (
    <section aria-labelledby="joiner-waiting-title" className="dl-session-card mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="mt-1 inline-flex h-3 w-3 shrink-0 rounded-full bg-blue-700" />
        <div>
          <h2 id="joiner-waiting-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">Waiting for creator approval</h2>
          <p role="status" aria-live="polite" className="mt-2 text-sm leading-6 text-slate-600">Your request is with the session creator. Joining has not connected the devices to each other.</p>
          <p className="mt-3 text-sm text-slate-600">Live updates: {signalRStatus(state.signalR)}</p>
        </div>
      </div>
      {state.signalR === "failed" || state.signalR === "disconnected" ? <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">Live updates are unavailable. Your request may still be pending; refresh status to check.
        <button type="button" disabled={reconnecting} onClick={async () => { setReconnecting(true); try { await reconnectRealtime(); } finally { setReconnecting(false); } }} className="mt-3 block min-h-10 rounded-md border border-amber-800 px-3 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-900 disabled:opacity-60">{reconnecting ? "Reconnecting…" : "Reconnect live updates"}</button>
      </div> : null}
      {state.error && sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)
        ? <p role="alert" className="mt-4 text-sm text-red-700">{sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)}</p>
        : error ? <p role="alert" className="mt-4 text-sm text-red-700">Could not withdraw the request. Refresh status before trying again.</p> : null}
      <button type="button" onClick={() => void handleWithdraw()} disabled={pending || state.pendingOperations.length > 0} className="mt-6 min-h-11 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">{pending ? "Withdrawing…" : "Withdraw request"}</button>
      <button type="button" onClick={() => void refreshStatus()} disabled={state.pendingOperations.length > 0} className="ml-3 min-h-11 rounded-lg px-3 py-2 font-semibold text-blue-800 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">Refresh status</button>
    </section>
  );
}

function signalRStatus(status: SessionState["signalR"]): string {
  switch (status) {
    case "not_started": return "Not started";
    case "connecting": return "Connecting";
    case "recovery_in_progress": return "Connecting";
    case "recovery_exhausted": return "Unavailable";
    case "transport_connected": return "Connected; peer connectivity is separate";
    case "disconnected": return "Disconnected";
    case "failed": return "Unavailable";
  }
}

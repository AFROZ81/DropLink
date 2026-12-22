import { useEffect, useState } from "react";
import type { SessionState } from "../model/sessionState";
import { sessionErrorMessage } from "../components/sessionErrorMessage";
import { useSession } from "../state/useSession";
import { PairingCodeQr } from "./PairingCodeQr";

interface CreatorWaitingProps { state: SessionState; }

function remainingSeconds(expiresAt: string | null, now: number): number {
  if (!expiresAt) return 0;
  const expiration = Date.parse(expiresAt);
  if (!Number.isFinite(expiration)) return 0;
  return Math.max(0, Math.ceil((expiration - now) / 1000));
}

export function CreatorWaiting({ state }: CreatorWaitingProps) {
  const { close, refreshStatus } = useSession();
  const session = state.session;
  const [now, setNow] = useState(() => Date.now());
  const [copyMessage, setCopyMessage] = useState("");
  const [manualCopy, setManualCopy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [action, setAction] = useState<"close" | "refresh" | null>(null);
  const seconds = remainingSeconds(session?.pairingCodeExpiresAt ?? null, now);
  const pairingCode = seconds > 0 ? session?.pairingCode ?? null : null;

  useEffect(() => {
    if (!session?.pairingCodeExpiresAt || seconds === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [session?.pairingCodeExpiresAt, seconds]);

  useEffect(() => {
    if (!copyMessage) return;
    const timer = window.setTimeout(() => setCopyMessage(""), 2500);
    return () => window.clearTimeout(timer);
  }, [copyMessage]);

  async function copyCode() {
    const currentCode = remainingSeconds(session?.pairingCodeExpiresAt ?? null, Date.now()) > 0
      ? session?.pairingCode ?? null
      : null;
    if (!currentCode) {
      setNow(Date.now());
      return;
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(currentCode);
      setManualCopy(false);
      setCopyMessage("Pairing code copied.");
    } catch {
      setManualCopy(true);
      setCopyMessage("Copy was unavailable. Select and copy the code manually.");
    }
  }

  async function runAction(kind: "close" | "refresh") {
    if (action) return;
    setAction(kind);
    setActionError(null);
    try {
      const succeeded = kind === "close" ? await close() : await refreshStatus();
      if (!succeeded) setActionError(kind === "close" ? "Could not close the session. Refresh status and try again." : "Could not refresh session status. Try again.");
    } finally { setAction(null); }
  }

  return (
    <section aria-labelledby="creator-waiting-title" className="dl-session-card mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="mt-1 inline-flex h-3 w-3 shrink-0 rounded-full bg-emerald-600" />
        <div>
          <h2 id="creator-waiting-title" tabIndex={-1} data-session-focus className="text-xl font-semibold text-slate-950">Waiting for another device</h2>
          <p role="status" aria-live="polite" className="mt-1 text-sm leading-6 text-slate-600">Share this temporary code. You will be able to approve the request in the next step.</p>
        </div>
      </div>
      <div className="mt-6 rounded-xl bg-slate-50 p-5 text-center">
        <p className="text-sm font-medium text-slate-700">Your pairing code</p>
        {pairingCode ? <>
          <p aria-label="Pairing code" className="mt-2 select-all font-mono text-4xl font-semibold tracking-[0.24em] text-slate-950 sm:text-5xl">{pairingCode}</p>
          <PairingCodeQr code={pairingCode} />
          <p className="mt-3 text-sm text-slate-600">Code valid for about {formatDuration(seconds)}.</p>
          {manualCopy ? <input aria-label="Select pairing code to copy manually" readOnly value={pairingCode} onFocus={(event) => event.currentTarget.select()} className="mt-3 min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-center font-mono text-lg tracking-widest text-slate-900" /> : null}
        </> : <p role="status" className="mt-3 text-sm font-medium text-amber-800">The displayed code is no longer valid. Refresh session status.</p>}
        <button type="button" onClick={copyCode} disabled={!pairingCode} className="mt-4 min-h-11 rounded-lg bg-blue-700 px-5 py-2.5 font-semibold text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-50">Copy code</button>
        {copyMessage ? <p role="status" aria-live="polite" className="mt-3 text-sm text-slate-700">{copyMessage}</p> : null}
      </div>
      <p className="mt-5 text-sm leading-6 text-slate-600">On the other device, open DropLink and enter this code. The server decides when the code expires.</p>
      {state.signalR === "failed" || state.signalR === "disconnected" ? <RealtimeNotice state={state} /> : null}
      {state.error && sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)
        ? <p role="alert" className="mt-4 text-sm text-red-700">{sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)}</p>
        : actionError ? <p role="alert" className="mt-4 text-sm text-red-700">{actionError}</p> : null}
      <div className="mt-6 flex flex-col gap-3 sm:flex-row">
        <button type="button" onClick={() => void runAction("refresh")} disabled={action !== null} className="min-h-11 flex-1 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{action === "refresh" ? "Refreshing…" : "Refresh status"}</button>
        <button type="button" onClick={() => void runAction("close")} disabled={action !== null} className="min-h-11 flex-1 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-60">{action === "close" ? "Closing…" : "Close session"}</button>
      </div>
    </section>
  );
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function RealtimeNotice({ state }: { state: SessionState }) {
  const { reconnectRealtime } = useSession();
  const [pending, setPending] = useState(false);
  return <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
    <p>Live updates are unavailable. Your session has not been discarded; refresh status to check for changes.</p>
    <button type="button" disabled={pending} onClick={async () => { setPending(true); try { await reconnectRealtime(); } finally { setPending(false); } }} className="mt-3 min-h-10 rounded-md border border-amber-700 px-3 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-800 disabled:opacity-60">{pending ? "Reconnecting…" : "Reconnect live updates"}</button>
    <span className="sr-only">SignalR status: {state.signalRFailure ?? state.signalR}.</span>
  </div>;
}

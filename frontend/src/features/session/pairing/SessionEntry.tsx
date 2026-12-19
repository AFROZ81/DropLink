import { useState, type FormEvent } from "react";
import type { SessionState } from "../model/sessionState";
import { sessionErrorMessage } from "../components/sessionErrorMessage";
import { useSession } from "../state/useSession";
import { hasRequiredWebRtcCapabilities } from "../../webrtc/model/browserCapabilities";

interface SessionEntryProps { state: SessionState; }

const outcomeMessages = {
  pairing_rejected: "The creator declined this pairing request.",
  approval_expired: "The pairing request expired before approval.",
  request_withdrawn: "The pairing request was withdrawn.",
  session_closed: "The session was closed.",
  session_expired: "The session expired and is no longer available.",
  session_failed: "The session ended unexpectedly. Start a new session to continue.",
  authorization_lost: "Session authorization is no longer valid. Start a new session to continue.",
  session_unavailable: "The session is no longer available. Start a new session to continue.",
} as const;

export function SessionEntry({ state }: SessionEntryProps) {
  const { create, join, dismissOutcome } = useSession();
  const webRtcCapabilitiesAvailable = hasRequiredWebRtcCapabilities();
  const [code, setCode] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<"create" | "join" | null>(null);
  const busy = activeAction !== null || state.pendingOperations.length > 0;

  async function submitJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!hasRequiredWebRtcCapabilities()) return;
    if (!/^[0-9]{6}$/.test(code)) {
      setValidationError("Enter all six digits from the pairing code.");
      return;
    }
    setValidationError(null);
    setActiveAction("join");
    try { await join(code); } finally { setActiveAction(null); }
  }

  async function submitCreate() {
    if (busy) return;
    if (!hasRequiredWebRtcCapabilities()) return;
    setActiveAction("create");
    try { await create(); } finally { setActiveAction(null); }
  }

  return (
    <section aria-labelledby="session-entry-title" className="mx-auto max-w-4xl">
      <div className="mb-6 text-center">
        <h2 id="session-entry-title" tabIndex={-1} data-session-focus className="text-2xl font-semibold tracking-tight text-slate-950">Start sharing</h2>
        <p className="mt-2 text-sm leading-6 text-slate-600">Create a temporary session or join one with its six-digit code.</p>
      </div>
      {!webRtcCapabilitiesAvailable ? <p id="webrtc-capability-error" role="alert" aria-live="assertive" className="mx-auto mb-5 max-w-xl rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-950">
        Your browser doesn&apos;t support the peer-to-peer connection features required by DropLink. Try opening DropLink in an up-to-date browser that supports WebRTC.
      </p> : null}
      <div className="grid gap-5 md:grid-cols-2">
        <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
          <h3 className="text-lg font-semibold text-slate-950">Create a session</h3>
          <p className="mt-2 min-h-12 text-sm leading-6 text-slate-600">Get a temporary pairing code to share with the other device.</p>
          <button type="button" onClick={submitCreate} disabled={busy || !webRtcCapabilitiesAvailable}
            aria-describedby={!webRtcCapabilitiesAvailable ? "webrtc-capability-error" : undefined}
            className="mt-5 min-h-11 w-full rounded-lg bg-blue-700 px-4 py-2.5 font-semibold text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">
            {activeAction === "create" ? "Creating session…" : "Create session"}
          </button>
        </article>
        <article className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
          <h3 className="text-lg font-semibold text-slate-950">Join a session</h3>
          <p className="mt-2 text-sm leading-6 text-slate-600">Enter the six-digit pairing code shown on the other device.</p>
          <form className="mt-4" onSubmit={submitJoin} noValidate aria-describedby={!webRtcCapabilitiesAvailable ? "webrtc-capability-error" : undefined}>
            <label htmlFor="pairing-code" className="block text-sm font-medium text-slate-800">Pairing code</label>
            <input id="pairing-code" name="pairingCode" type="text" inputMode="numeric" autoComplete="one-time-code"
              pattern="[0-9]{6}" maxLength={6} value={code} onChange={(event) => {
                setCode(event.currentTarget.value);
                if (validationError) setValidationError(null);
              }} aria-invalid={validationError !== null} aria-describedby={validationError ? "pairing-code-error" : "pairing-code-help"}
              className="mt-2 min-h-12 w-full rounded-lg border border-slate-300 bg-white px-4 text-lg tracking-[0.25em] text-slate-950 placeholder:tracking-normal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700" placeholder="000000" />
            <p id="pairing-code-help" className="sr-only">Enter exactly six digits. Leading zeros are part of the code.</p>
            {validationError ? <p id="pairing-code-error" role="alert" className="mt-2 text-sm font-medium text-red-700">{validationError}</p> : null}
            <button type="submit" disabled={busy || !webRtcCapabilitiesAvailable}
              aria-describedby={!webRtcCapabilitiesAvailable ? "webrtc-capability-error" : undefined}
              className="mt-4 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-4 py-2.5 font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60">
              {activeAction === "join" ? "Joining session…" : "Join session"}
            </button>
          </form>
        </article>
      </div>
      {state.outcome ? <div role="status" aria-live="polite" aria-atomic="true" className="mx-auto mt-5 flex max-w-xl items-start justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm leading-6 text-slate-800">
        <p>{outcomeMessages[state.outcome]}</p>
        <button type="button" aria-label="Dismiss session notice" onClick={dismissOutcome} className="shrink-0 rounded px-2 py-1 font-semibold text-blue-800 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">Dismiss</button>
      </div> : null}
      {state.error && !state.outcome && sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)
        ? <p role="alert" className="mx-auto mt-5 max-w-xl rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-800">{sessionErrorMessage(state.error, state.errorStatus, state.retryAfterMs, state.errorOperation)}</p>
        : null}
    </section>
  );
}

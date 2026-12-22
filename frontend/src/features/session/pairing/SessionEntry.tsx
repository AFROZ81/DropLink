import { useState, type FormEvent } from "react";
import type { SessionState } from "../model/sessionState";
import { sessionErrorMessage } from "../components/sessionErrorMessage";
import { useSession } from "../state/useSession";
import { inspectBrowserCapabilities, unsupportedBrowserMessage } from "../../webrtc/model/browserCapabilities";

interface SessionEntryProps { state: SessionState; initialPairingCode?: string | null; }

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

export function SessionEntry({ state, initialPairingCode = null }: SessionEntryProps) {
  const { create, join, dismissOutcome } = useSession();
  const capabilityAssessment = inspectBrowserCapabilities();
  const browserCapabilitiesAvailable = capabilityAssessment.supported;
  const capabilityMessage = unsupportedBrowserMessage(capabilityAssessment);
  const [code, setCode] = useState(() => initialPairingCode ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<"create" | "join" | null>(null);
  const busy = activeAction !== null || state.pendingOperations.length > 0;

  async function submitJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!inspectBrowserCapabilities().supported) return;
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
    if (!inspectBrowserCapabilities().supported) return;
    setActiveAction("create");
    try { await create(); } finally { setActiveAction(null); }
  }

  return (
    <section aria-labelledby="session-entry-title" className="mx-auto max-w-5xl">
      <div className="dl-welcome">
        <p className="dl-eyebrow">Secure cross-device sharing</p>
        <h2 id="session-entry-title" tabIndex={-1} data-session-focus>Connect. Share. Done.</h2>
        <p className="dl-welcome__copy">Share files, text and links between connected devices.</p>
      </div>
      {!browserCapabilitiesAvailable ? <p id="session-capability-error" role="alert" aria-live="assertive" className="dl-alert dl-alert--warning mx-auto mb-5 max-w-xl">
        {capabilityMessage}
      </p> : null}
      <div className="dl-entry-grid">
        <article className="dl-entry-card dl-entry-card--create">
          <span className="dl-entry-icon" aria-hidden="true"><svg viewBox="0 0 32 32"><rect x="5" y="4" width="15" height="24" rx="3"/><path d="M20 12h4a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-4M12 10v8m-4-4h8"/></svg></span>
          <h3>Create a session</h3>
          <p>Start a temporary connection and get a six-digit code for your other device.</p>
          <button type="button" onClick={submitCreate} disabled={busy || !browserCapabilitiesAvailable}
            aria-describedby={!browserCapabilitiesAvailable ? "session-capability-error" : undefined}
            className="dl-button dl-button--primary dl-entry-action">
            {activeAction === "create" ? "Creating session…" : "Create session"}
          </button>
        </article>
        <article className="dl-entry-card dl-entry-card--join">
          <span className="dl-entry-icon" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M13 7H8a3 3 0 0 0-3 3v15a3 3 0 0 0 3 3h16a3 3 0 0 0 3-3v-5M17 5h10v10M27 5 14 18"/></svg></span>
          <h3>Join a session</h3>
          <p>Enter the six-digit pairing code shown on the other device.</p>
          <form className="dl-entry-form" onSubmit={submitJoin} noValidate aria-describedby={!browserCapabilitiesAvailable ? "session-capability-error" : undefined}>
            <label htmlFor="pairing-code">Pairing code</label>
            <input id="pairing-code" name="pairingCode" type="text" inputMode="numeric" autoComplete="one-time-code"
              pattern="[0-9]{6}" maxLength={6} value={code} onChange={(event) => {
                setCode(event.currentTarget.value);
                if (validationError) setValidationError(null);
              }} aria-invalid={validationError !== null} aria-describedby={validationError ? "pairing-code-error" : "pairing-code-help"}
              className="dl-pairing-input" placeholder="000000" />
            <p id="pairing-code-help" className="sr-only">Enter exactly six digits. Leading zeros are part of the code.</p>
            {validationError ? <p id="pairing-code-error" role="alert" className="dl-form-error">{validationError}</p> : null}
            <button type="submit" disabled={busy || !browserCapabilitiesAvailable}
              aria-describedby={!browserCapabilitiesAvailable ? "session-capability-error" : undefined}
              className="dl-button dl-button--secondary dl-entry-action">
              {activeAction === "join" ? "Joining session…" : "Join session"}
            </button>
          </form>
        </article>
      </div>
      <ol className="dl-steps" aria-label="How DropLink works"><li><span>01</span>Connect devices</li><li><span>02</span>Choose what to share</li><li><span>03</span>Transfer securely</li></ol>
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

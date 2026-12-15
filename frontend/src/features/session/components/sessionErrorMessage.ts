import type { SessionApiErrorKind } from "../api/sessionApiErrors";
import type { SessionOperation } from "../model/sessionState";

/** Maps safe error categories to UI copy; server-provided text is never accepted here. */
export function sessionErrorMessage(
  error: SessionApiErrorKind | "conflicting_snapshot" | null,
  status: number | null,
  retryAfterMs: number | null,
  operation: SessionOperation | null,
): string | null {
  if (!error) return null;
  if (error === "caller_cancelled") return null;
  if (status === 403) return "You are not permitted to perform this action in the current session.";

  switch (error) {
    case "invalid_request": return "Check the pairing code and request details, then try again.";
    case "authentication_or_authorization": return "Session authorization was not accepted. Start a new session.";
    case "session_unavailable": return "That session is no longer available. Check the code or create a new session.";
    case "state_conflict": return "The session changed before that action completed. Refresh its status before trying again.";
    case "rate_limited": {
      if (retryAfterMs === null || retryAfterMs <= 0 || !Number.isFinite(retryAfterMs)) {
        return "Too many requests. Wait a little before trying again.";
      }
      const seconds = Math.ceil(retryAfterMs / 1000);
      return `Too many requests. Wait about ${seconds} ${seconds === 1 ? "second" : "seconds"} before trying again.`;
    }
    case "service_unavailable":
      return isMutation(operation)
        ? "The service is temporarily unavailable. The action may have been processed; verify its outcome before repeating it."
        : "The service is temporarily unavailable. Please try again shortly.";
    case "network_failure":
      return isMutation(operation)
        ? "The network failed before the result could be confirmed. The action may have been processed; verify its outcome before repeating it."
        : "Could not reach the service. Check your connection and try again.";
    case "request_timeout":
      return isMutation(operation)
        ? "The request timed out before its result could be confirmed. The action may have been processed; verify its outcome before repeating it."
        : "The request timed out. Check your connection and try again.";
    case "unexpected_response":
      return isMutation(operation)
        ? "The service returned an unexpected response. The action may have been processed; verify its outcome before repeating it."
        : "The service returned an unexpected response. Please try again.";
    case "conflicting_snapshot": return "Session status conflicted. Refresh status before continuing.";
  }
}

function isMutation(operation: SessionOperation | null): boolean {
  return operation !== null && operation !== "refresh";
}

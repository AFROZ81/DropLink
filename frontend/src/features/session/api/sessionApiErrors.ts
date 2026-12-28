export type SessionApiErrorKind =
  | "invalid_request"
  | "authentication_or_authorization"
  | "session_unavailable"
  | "state_conflict"
  | "rate_limited"
  | "service_unavailable"
  | "network_failure"
  | "request_timeout"
  | "caller_cancelled"
  | "unexpected_response";

export const knownSessionErrorCodes = [
  "invalid_request", "invalid_pairing_code_format", "pairing_code_unavailable",
  "authentication_required", "unauthorized", "invalidinput", "notfound",
  "capacityreached", "codeunavailable", "invalidstate", "expired", "conflict",
  "rate_limit_exceeded", "request_too_large", "session_unavailable",
  "connection_unavailable", "internal_error",
  "invalid_transfer_request", "transfer_forbidden", "transfer_unavailable", "transfer_capacity_unavailable",
  "invalid_transfer_state", "transfer_conflict", "transfer_busy", "stale_transfer_revision", "stale_admission_sequence",
  "transfer_operation_conflict", "transfer_expired", "transfer_result_expired",
  "request_id_conflict",
] as const;

export type SessionApiErrorCode = (typeof knownSessionErrorCodes)[number];

export class SessionApiError extends Error {
  readonly name = "SessionApiError";
  readonly kind: SessionApiErrorKind;
  readonly status: number | null;
  readonly code: SessionApiErrorCode | null;
  readonly retryAfterMs: number | null;

  constructor(
    kind: SessionApiErrorKind,
    status: number | null = null,
    code: SessionApiErrorCode | null = null,
    retryAfterMs: number | null = null,
  ) {
    super(safeMessage(kind));
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

function safeMessage(kind: SessionApiErrorKind): string {
  switch (kind) {
    case "invalid_request": return "The session request is invalid.";
    case "authentication_or_authorization": return "Session authorization was not accepted.";
    case "session_unavailable": return "The requested session is unavailable.";
    case "state_conflict": return "The session cannot perform that operation in its current state.";
    case "rate_limited": return "Too many requests. Try again later.";
    case "service_unavailable": return "The session service is temporarily unavailable.";
    case "network_failure": return "The session service could not be reached.";
    case "request_timeout": return "The session request timed out. A mutation may already have been processed by the server.";
    case "caller_cancelled": return "The session request was cancelled. A mutation may already have been processed by the server.";
    case "unexpected_response": return "The session service returned an unexpected response.";
  }
}

export function isSessionApiErrorCode(value: unknown): value is SessionApiErrorCode {
  return typeof value === "string" && (knownSessionErrorCodes as readonly string[]).includes(value);
}

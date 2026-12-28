import {
  type ConnectionTicketResponse,
  type CreateSessionResponse,
  type JoinSessionResponse,
  type SessionStatusResponse,
  type SessionTransportResponse,
  type RecoveryOperationResponse,
  sessionStatuses,
} from "../model/sessionContracts";
import { isCanonicalGuid, isCanonicalSessionCounter, isRecoveryCycle, isRecoveryOperationResponse, isSessionTransport, isSafeRevision } from "../model/recoveryContracts";
import {
  isSessionApiErrorCode,
  SessionApiError,
  type SessionApiErrorCode,
  type SessionApiErrorKind,
} from "./sessionApiErrors";

export const SESSION_REQUEST_TIMEOUT_MS = 10_000;
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const credentialPattern = /^[A-Za-z0-9_-]{43}$/;

export interface SessionRequestOptions {
  signal?: AbortSignal;
}

export function createSession(options?: SessionRequestOptions): Promise<CreateSessionResponse> {
  return request("/api/sessions", "POST", 201, isCreateResponse, undefined, undefined, options);
}

export function joinSession(pairingCode: string, options?: SessionRequestOptions): Promise<JoinSessionResponse> {
  if (!isPairingCode(pairingCode)) throw new SessionApiError("invalid_request");
  return request("/api/sessions/join", "POST", 200, isJoinResponse, { pairingCode }, undefined, options);
}

export function getSessionStatus(sessionId: string, credential: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  return protectedRequest(sessionId, credential, "GET", "", 200,
    (value): value is SessionStatusResponse => isStatusResponse(value, ["WaitingForPeer", "AwaitingApproval", "Closed", "Expired"]), undefined, options);
}

export function approveParticipant(sessionId: string, credential: string, pendingParticipantId: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  return lifecycleWithPending(sessionId, credential, "approve", pendingParticipantId, options);
}

export function rejectParticipant(sessionId: string, credential: string, pendingParticipantId: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  return lifecycleWithPending(sessionId, credential, "reject", pendingParticipantId, options);
}

export function withdrawJoinRequest(sessionId: string, credential: string, options?: SessionRequestOptions): Promise<void> {
  return protectedRequest(sessionId, credential, "POST", "withdraw", 204, (value): value is void => value === undefined, undefined, options, () => undefined);
}

export function reportConnected(sessionId: string, credential: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  return lifecycleStatus(sessionId, credential, "connected", options);
}

export function closeSession(sessionId: string, credential: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  return lifecycleStatus(sessionId, credential, "close", options);
}

export function requestConnectionTicket(sessionId: string, credential: string, options?: SessionRequestOptions, recoveryCycleId?: string): Promise<ConnectionTicketResponse> {
  if (recoveryCycleId !== undefined && !isCanonicalGuid(recoveryCycleId)) throw new SessionApiError("invalid_request");
  const suffix = recoveryCycleId === undefined ? "connection-ticket" : `connection-ticket?recoveryCycleId=${encodeURIComponent(recoveryCycleId)}`;
  return protectedRequest(sessionId, credential, "POST", suffix, 200, isTicketResponse, undefined, options);
}

export interface RecoveryCommandRequest {
  requestId: string;
  operation: "startSignalROnly" | "startTransport" | "requestReplacementNegotiation";
  expectedSessionRevision: number;
  recoveryCycleId: string | null;
  negotiationEpoch: string;
  readinessGeneration: string;
}

export interface RecoveryReadinessRequest {
  requestId: string;
  report: "transportLost" | "participantReady";
  expectedSessionRevision: number;
  recoveryCycleId: string;
  negotiationEpoch: string;
  readinessGeneration: string;
}

export function executeRecoveryCommand(sessionId: string, credential: string, requestBody: RecoveryCommandRequest, options?: SessionRequestOptions): Promise<RecoveryOperationResponse> {
  if (!isRecoveryCommandRequest(requestBody)) throw new SessionApiError("invalid_request");
  return protectedRequest(sessionId, credential, "POST", "recovery", 200, isRecoveryOperationResponse, requestBody, options);
}

export function reportRecoveryReadiness(sessionId: string, credential: string, requestBody: RecoveryReadinessRequest, options?: SessionRequestOptions): Promise<RecoveryOperationResponse> {
  if (!isRecoveryReadinessRequest(requestBody)) throw new SessionApiError("invalid_request");
  return protectedRequest(sessionId, credential, "POST", "recovery/readiness", 200, isRecoveryOperationResponse, requestBody, options);
}

function isRecoveryCommandRequest(value: unknown): value is RecoveryCommandRequest {
  return isRecord(value) && isCanonicalGuid(value.requestId) &&
    (value.operation === "startSignalROnly" || value.operation === "startTransport" || value.operation === "requestReplacementNegotiation") &&
    isSafeRevision(value.expectedSessionRevision) && (value.recoveryCycleId === null || isCanonicalGuid(value.recoveryCycleId)) &&
    isCanonicalSessionCounter(value.negotiationEpoch) && isCanonicalSessionCounter(value.readinessGeneration) &&
    !(value.operation === "requestReplacementNegotiation" && value.recoveryCycleId === null);
}

function isRecoveryReadinessRequest(value: unknown): value is RecoveryReadinessRequest {
  return isRecord(value) && isCanonicalGuid(value.requestId) && (value.report === "transportLost" || value.report === "participantReady") &&
    isSafeRevision(value.expectedSessionRevision) && isCanonicalGuid(value.recoveryCycleId) &&
    isCanonicalSessionCounter(value.negotiationEpoch) && isCanonicalSessionCounter(value.readinessGeneration);
}

function lifecycleWithPending(sessionId: string, credential: string, action: "approve" | "reject", pendingParticipantId: string, options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  if (!isGuid(pendingParticipantId)) throw new SessionApiError("invalid_request");
  const zeroCounterStatuses = action === "reject" ? ["WaitingForPeer"] : [];
  return protectedRequest(sessionId, credential, "POST", action, 200,
    (value): value is SessionStatusResponse => isStatusResponse(value, zeroCounterStatuses), { pendingParticipantId }, options);
}

function lifecycleStatus(sessionId: string, credential: string, action: "connected" | "close", options?: SessionRequestOptions): Promise<SessionStatusResponse> {
  const zeroCounterStatuses = action === "close" ? ["Closed"] : [];
  return protectedRequest(sessionId, credential, "POST", action, 200,
    (value): value is SessionStatusResponse => isStatusResponse(value, zeroCounterStatuses), undefined, options);
}

function protectedRequest<T>(sessionId: string, credential: string, method: string, suffix: string, expectedStatus: number, validate: (value: unknown) => value is T, body?: unknown, options?: SessionRequestOptions, emptyResult?: () => T): Promise<T> {
  if (!isGuid(sessionId) || !credentialPattern.test(credential)) throw new SessionApiError("invalid_request");
  const path = `/api/sessions/${sessionId}${suffix ? `/${suffix}` : ""}`;
  return request(path, method, expectedStatus, validate, body, credential, options, emptyResult);
}

async function request<T>(path: string, method: string, expectedStatus: number, validate: (value: unknown) => value is T, body?: unknown, credential?: string, options?: SessionRequestOptions, emptyResult?: () => T): Promise<T> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw new SessionApiError("caller_cancelled");

  const controller = new AbortController();
  let timedOut = false;
  const cancelFromCaller = () => controller.abort();
  callerSignal?.addEventListener("abort", cancelFromCaller, { once: true });
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, SESSION_REQUEST_TIMEOUT_MS);

  try {
    const headers = new Headers({ Accept: "application/json" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (credential !== undefined) headers.set("Authorization", `Bearer ${credential}`);
    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });

    if (response.status !== expectedStatus) {
      const errorBody: unknown = await readJsonSafely(response, controller.signal);
      throw mapHttpError(response.status, errorBody, response.headers.get("Retry-After"));
    }
    if (expectedStatus === 204 && emptyResult) return emptyResult();
    const payload = await readJsonSafely(response, controller.signal);
    if (payload === undefined || !validate(payload)) throw new SessionApiError("unexpected_response", response.status);
    return payload;
  } catch (error) {
    if (error instanceof SessionApiError) throw error;
    if (callerSignal?.aborted) throw new SessionApiError("caller_cancelled");
    if (timedOut) throw new SessionApiError("request_timeout");
    throw new SessionApiError("network_failure");
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", cancelFromCaller);
  }
}

async function readJsonSafely(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!text) return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

function mapHttpError(status: number, body: unknown, retryAfter: string | null): SessionApiError {
  const codeValue = isRecord(body) ? body.code : undefined;
  const code = isSessionApiErrorCode(codeValue) ? codeValue : null;
  const retryAfterMs = status === 429 ? parseRetryAfter(retryAfter) : null;
  return new SessionApiError(kindForStatus(status, code), status, code, retryAfterMs);
}

function kindForStatus(status: number, code: SessionApiErrorCode | null): SessionApiErrorKind {
  if (status === 400 || status === 413 || status === 415) return "invalid_request";
  if (status === 401 || status === 403) return "authentication_or_authorization";
  if (status === 404) return "session_unavailable";
  if (status === 409) return "state_conflict";
  if (status === 429) return "rate_limited";
  if (status === 503) return code === "session_unavailable" ? "session_unavailable" : "service_unavailable";
  if (status >= 500) return "service_unavailable";
  return code === "pairing_code_unavailable" ? "session_unavailable" : "unexpected_response";
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value?.trim()) return null;
  const normalized = value.trim();
  if (/^\d+$/.test(normalized)) return Number(normalized) * 1000;
  const date = Date.parse(normalized);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function isCreateResponse(value: unknown): value is CreateSessionResponse {
  return isRecord(value) && isGuid(value.sessionId) && isGuid(value.participantId) && isCredential(value.credential) &&
    isPairingCode(value.pairingCode) && isDate(value.expiresAt) && isSessionStatus(value.status);
}
function isJoinResponse(value: unknown): value is JoinSessionResponse {
  return isRecord(value) && isGuid(value.sessionId) && isGuid(value.participantId) && isCredential(value.credential) &&
    value.status === "AwaitingApproval" && value.permission === "Pending";
}
function isStatusResponse(value: unknown, unavailableZeroCounterStatuses: readonly string[] = []): value is SessionStatusResponse {
  return isRecord(value) && isGuid(value.sessionId) && isSessionStatus(value.status) && isGuid(value.participantId) &&
    (value.role === "Creator" || value.role === "Joiner") && (value.permission === "Pending" || value.permission === "Approved") &&
    isDate(value.createdAt) && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    (value.pendingParticipantId === null || isGuid(value.pendingParticipantId)) &&
    (value.transport === null || isSessionTransport(value.transport) ||
      (unavailableZeroCounterStatuses.includes(value.status) && isInitialUnavailableTransport(value.transport))) &&
    (value.recovery === null || isRecoveryCycle(value.recovery)) && typeof value.recoveryRetryEligible === "boolean";
}
function isInitialUnavailableTransport(value: unknown): value is SessionTransportResponse {
  return isRecord(value) &&
    value.status === "Unavailable" && value.negotiationEpoch === "0" && value.readinessGeneration === "0" && value.participantReady === false;
}
function isTicketResponse(value: unknown): value is ConnectionTicketResponse {
  return isRecord(value) && isCredential(value.ticket) && isDate(value.expiresAt);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isGuid(value: unknown): value is string {
  return typeof value === "string" && guidPattern.test(value);
}
function isCredential(value: unknown): value is string {
  return typeof value === "string" && credentialPattern.test(value);
}
function isPairingCode(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{6}$/.test(value);
}
function isDate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}
function isSessionStatus(value: unknown): value is (typeof sessionStatuses)[number] {
  return typeof value === "string" && (sessionStatuses as readonly string[]).includes(value);
}

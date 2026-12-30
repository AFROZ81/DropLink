import { SESSION_REQUEST_TIMEOUT_MS, parseRetryAfter } from "../../session/api/sessionApi";
import { isSessionApiErrorCode, SessionApiError } from "../../session/api/sessionApiErrors";
import { parseTransferMutation, parseTransferReconciliation, transportCounterToWireNumber, type CreateTransferRequest, type TransferDecisionRequest, type BoundTransferOperationRequest, type TransferOperationRequest, type TransferOutcomeRequest, type TransferProgressRequest, type TransferReconciliation, type TransferMutationResult } from "../model/transferContracts";

export interface TransferRequestOptions { signal?: AbortSignal; onResponseStatus?(status: number): void; }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const transferApi = {
  create(sessionId: string, credential: string, request: CreateTransferRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", `/api/sessions/${segment(sessionId)}/transfers`, credential, request, sessionId, undefined, [201], options);
  },
  current(sessionId: string, credential: string, options?: TransferRequestOptions): Promise<TransferReconciliation> {
    return read(`/api/sessions/${segment(sessionId)}/transfers/current`, credential, sessionId, undefined, options);
  },
  read(sessionId: string, transferId: string, credential: string, options?: TransferRequestOptions): Promise<TransferReconciliation> {
    return read(`/api/sessions/${segment(sessionId)}/transfers/${segment(transferId)}`, credential, sessionId, transferId, options);
  },
  decide(sessionId: string, transferId: string, credential: string, request: TransferDecisionRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "decision"), credential, request, sessionId, transferId, [200], options);
  },
  start(sessionId: string, transferId: string, credential: string, request: BoundTransferOperationRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "start"), credential, request, sessionId, transferId, [200], options);
  },
  progress(sessionId: string, transferId: string, credential: string, request: TransferProgressRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "progress"), credential, request, sessionId, transferId, [200], options);
  },
  verifying(sessionId: string, transferId: string, credential: string, request: TransferProgressRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "verifying"), credential, request, sessionId, transferId, [200], options);
  },
  outcome(sessionId: string, transferId: string, credential: string, request: TransferOutcomeRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "outcome"), credential, request, sessionId, transferId, [200], options);
  },
  cancel(sessionId: string, transferId: string, credential: string, request: TransferOperationRequest, options?: TransferRequestOptions): Promise<TransferMutationResult> {
    return mutate("POST", path(sessionId, transferId, "cancel"), credential, request, sessionId, transferId, [200], options);
  },
};

function segment(value: string): string { if (!uuid.test(value)) throw new SessionApiError("invalid_request"); return encodeURIComponent(value); }
function path(sessionId: string, transferId: string, action: string): string {
  return `/api/sessions/${segment(sessionId)}/transfers/${segment(transferId)}/${action}`;
}
async function read(url: string, credential: string, sessionId: string, transferId?: string, options?: TransferRequestOptions): Promise<TransferReconciliation> {
  const value = await request(url, "GET", credential, undefined, options);
  const parsed = parseTransferReconciliation(value, sessionId, transferId);
  if (!parsed) throw new SessionApiError("unexpected_response");
  return parsed;
}
async function mutate(method: "POST", url: string, credential: string, body: object, sessionId: string, transferId: string | undefined,
  statuses: readonly number[], options?: TransferRequestOptions): Promise<TransferMutationResult> {
  const value = await request(url, method, credential, serializeTransportBinding(body), options, statuses);
  const parsed = parseTransferMutation(value, sessionId, transferId);
  if (!parsed) throw new SessionApiError("unexpected_response");
  return parsed;
}

function serializeTransportBinding(body: object): object {
  const value = body as Record<string, unknown>;
  const epoch = value.expectedNegotiationEpoch;
  const generation = value.expectedReadinessGeneration;
  if (epoch === undefined && generation === undefined) return body;
  if (typeof epoch !== "string" || typeof generation !== "string") throw new SessionApiError("invalid_request");
  const expectedNegotiationEpoch = transportCounterToWireNumber(epoch);
  const expectedReadinessGeneration = transportCounterToWireNumber(generation);
  if (expectedNegotiationEpoch === null || expectedReadinessGeneration === null) throw new SessionApiError("invalid_request");
  return { ...value, expectedNegotiationEpoch, expectedReadinessGeneration };
}
async function request(url: string, method: string, credential: string, body: object | undefined,
  options?: TransferRequestOptions, expectedStatuses?: readonly number[]): Promise<unknown> {
  if (!credential || options?.signal?.aborted) throw new SessionApiError(options?.signal?.aborted ? "caller_cancelled" : "authentication_or_authorization");
  const controller = new AbortController();
  let timedOut = false;
  const callerAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", callerAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, SESSION_REQUEST_TIMEOUT_MS);
  try {
    if (options?.signal?.aborted) throw new SessionApiError("caller_cancelled");
    const response = await fetch(url, { method, credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal,
      headers: { Authorization: `Bearer ${credential}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    try { options?.onResponseStatus?.(response.status); } catch { /* Optional observers cannot affect requests. */ }
    if (!response.ok) throw await httpError(response);
    if (expectedStatuses && !expectedStatuses.includes(response.status)) throw new SessionApiError("unexpected_response", response.status);
    try { return await response.json() as unknown; } catch { throw new SessionApiError("unexpected_response", response.status); }
  } catch (error) {
    if (options?.signal?.aborted) throw new SessionApiError("caller_cancelled");
    if (timedOut) throw new SessionApiError("request_timeout");
    if (error instanceof SessionApiError) throw error;
    throw new SessionApiError("network_failure");
  } finally { clearTimeout(timer); options?.signal?.removeEventListener("abort", callerAbort); }
}
async function httpError(response: Response): Promise<SessionApiError> {
  let code: string | null = null;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "code" in body && typeof body.code === "string") code = body.code;
  } catch { /* Safe generic handling for non-JSON and malformed error responses. */ }
  const known = isSessionApiErrorCode(code) ? code : null;
  let kind: ConstructorParameters<typeof SessionApiError>[0] = "unexpected_response";
  if (response.status === 401 || response.status === 403) kind = "authentication_or_authorization";
  else if (response.status === 404) kind = "session_unavailable";
  else if (response.status === 409) kind = "state_conflict";
  else if (response.status === 429) kind = "rate_limited";
  else if (response.status === 503 || response.status >= 500) kind = "service_unavailable";
  else if (response.status >= 400 && response.status < 500) kind = "invalid_request";
  return new SessionApiError(kind, response.status, known, parseRetryAfter(response.headers.get("Retry-After")));
}

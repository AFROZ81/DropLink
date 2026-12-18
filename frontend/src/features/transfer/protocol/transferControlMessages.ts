import { TRANSFER_FAILURE_CODES, TRANSFER_MAX_CONTROL_BYTES } from "./transferProtocolConstants";
import type { TransferFailureCode } from "./transferProtocolConstants";

interface ControlBase { readonly v: 1; readonly sessionId: string; readonly transferId: string; }
export type TransferControlMessage =
  | (ControlBase & { readonly type: "start"; readonly kind: "file" | "text" | "link"; readonly expectedBytes: number; readonly chunkPayloadSize: number })
  | (ControlBase & { readonly type: "end"; readonly chunkCount: number; readonly totalBytes: number })
  | (ControlBase & { readonly type: "completion-ack"; readonly chunkCount: number; readonly totalBytes: number })
  | (ControlBase & { readonly type: "receiver-ready" })
  | (ControlBase & { readonly type: "cancel"; readonly reason: "user" })
  | (ControlBase & { readonly type: "failure"; readonly code: TransferFailureCode });
export type TransferControlParseResult = { valid: true; message: TransferControlMessage } | { valid: false; failure: "invalid_control" | "control_too_large" | "identity_mismatch" };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failureSet = new Set<string>(TRANSFER_FAILURE_CODES);
export function isCanonicalUuid(value: unknown): value is string { return typeof value === "string" && uuidPattern.test(value) && value === value.toLowerCase() && value !== "00000000-0000-0000-0000-000000000000"; }

export function parseTransferControl(bytes: Uint8Array, expected?: { readonly sessionId: string; readonly transferId?: string }): TransferControlParseResult {
  if (bytes.byteLength > TRANSFER_MAX_CONTROL_BYTES) return { valid: false, failure: "control_too_large" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (hasDuplicateKeys(text)) return { valid: false, failure: "invalid_control" };
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !hasValidUnicode(parsed) || parsed.v !== 1 || !isCanonicalUuid(parsed.sessionId) || !isCanonicalUuid(parsed.transferId)) return { valid: false, failure: "invalid_control" };
    const common = ["v", "type", "sessionId", "transferId"];
    let message: TransferControlMessage;
    switch (parsed.type) {
      case "start":
        if (!hasExactKeys(parsed, [...common, "kind", "expectedBytes", "chunkPayloadSize"]) || !["file", "text", "link"].includes(String(parsed.kind)) || !isSafeIntegerIn(parsed.expectedBytes, 0, 104_857_600) || !isSafeIntegerIn(parsed.chunkPayloadSize, 1, 16_384)) return { valid: false, failure: "invalid_control" };
        if (parsed.kind !== "file" && parsed.kind !== "text" && parsed.kind !== "link") return { valid: false, failure: "invalid_control" };
        if (parsed.kind !== "file" && parsed.expectedBytes > 30_000) return { valid: false, failure: "invalid_control" };
        message = { v: 1, type: "start", sessionId: parsed.sessionId, transferId: parsed.transferId, kind: parsed.kind, expectedBytes: parsed.expectedBytes, chunkPayloadSize: parsed.chunkPayloadSize };
        break;
      case "end":
      case "completion-ack":
        if (!hasExactKeys(parsed, [...common, "chunkCount", "totalBytes"]) || !isSafeIntegerIn(parsed.chunkCount, 0, 8_192) || !isSafeIntegerIn(parsed.totalBytes, 0, 104_857_600)) return { valid: false, failure: "invalid_control" };
        message = { v: 1, type: parsed.type, sessionId: parsed.sessionId, transferId: parsed.transferId, chunkCount: parsed.chunkCount, totalBytes: parsed.totalBytes };
        break;
      case "cancel":
        if (!hasExactKeys(parsed, [...common, "reason"]) || parsed.reason !== "user") return { valid: false, failure: "invalid_control" };
        message = { v: 1, type: "cancel", sessionId: parsed.sessionId, transferId: parsed.transferId, reason: "user" };
        break;
      case "receiver-ready":
        if (!hasExactKeys(parsed, common)) return { valid: false, failure: "invalid_control" };
        message = { v: 1, type: "receiver-ready", sessionId: parsed.sessionId, transferId: parsed.transferId };
        break;
      case "failure":
        if (!hasExactKeys(parsed, [...common, "code"]) || !isFailureCode(parsed.code)) return { valid: false, failure: "invalid_control" };
        message = { v: 1, type: "failure", sessionId: parsed.sessionId, transferId: parsed.transferId, code: parsed.code };
        break;
      default: return { valid: false, failure: "invalid_control" };
    }
    if (expected && (message.sessionId.toLowerCase() !== expected.sessionId.toLowerCase() || (expected.transferId !== undefined && message.transferId.toLowerCase() !== expected.transferId.toLowerCase()))) return { valid: false, failure: "identity_mismatch" };
    return { valid: true, message };
  } catch { return { valid: false, failure: "invalid_control" }; }
}

export function encodeTransferControl(message: TransferControlMessage, maximumBytes = TRANSFER_MAX_CONTROL_BYTES): Uint8Array | null {
  if (!isControlShape(message)) return null;
  try { const bytes = new TextEncoder().encode(JSON.stringify(message)); return bytes.byteLength <= Math.min(TRANSFER_MAX_CONTROL_BYTES, maximumBytes) ? bytes : null; }
  catch { return null; }
}
export function validateControlDirection(message: TransferControlMessage, senderRole: "sender" | "receiver"): boolean {
  if (message.type === "start" || message.type === "end") return senderRole === "sender";
  if (message.type === "completion-ack" || message.type === "receiver-ready") return senderRole === "receiver";
  return true;
}
function isControlShape(value: unknown): value is TransferControlMessage {
  if (!isRecord(value) || value.v !== 1 || !isCanonicalUuid(value.sessionId) || !isCanonicalUuid(value.transferId)) return false;
  try { return parseTransferControl(new TextEncoder().encode(JSON.stringify(value))).valid; } catch { return false; }
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean { const actual = Object.keys(value); return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key)); }
function isSafeIntegerIn(value: unknown, min: number, max: number): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max; }
function isFailureCode(value: unknown): value is TransferFailureCode { return typeof value === "string" && failureSet.has(value); }
function hasValidUnicode(value: unknown): boolean {
  if (typeof value === "string") return !hasUnpairedSurrogate(value);
  if (Array.isArray(value)) return value.every(hasValidUnicode);
  if (isRecord(value)) return Object.entries(value).every(([key, item]) => !hasUnpairedSurrogate(key) && hasValidUnicode(item));
  return true;
}
function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) { const code = value.charCodeAt(i); if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(++i); if (!(next >= 0xdc00 && next <= 0xdfff)) return true; } else if (code >= 0xdc00 && code <= 0xdfff) return true; }
  return false;
}
function hasDuplicateKeys(text: string): boolean {
  let index = 0;
  const whitespace = () => { while (/\s/.test(text[index] ?? "")) index++; };
  const readString = (): string => {
    const start = index++;
    while (index < text.length) {
      const char = text[index++];
      if (char === "\\") index++;
      else if (char === '"') {
        const parsed: unknown = JSON.parse(text.slice(start, index));
        if (typeof parsed !== "string") throw new Error("invalid-json");
        return parsed;
      }
    }
    throw new Error("invalid-json");
  };
  const readValue = (): boolean => {
    whitespace();
    if (text[index] === '"') { readString(); return false; }
    if (text[index] === "{") {
      index++; whitespace(); const keys = new Set<string>();
      if (text[index] === "}") { index++; return false; }
      while (index < text.length) {
        whitespace(); const key = readString();
        if (keys.has(key)) return true;
        keys.add(key); whitespace(); index++; // JSON.parse below validates the colon.
        if (readValue()) return true;
        whitespace(); const separator = text[index++];
        if (separator === "}") return false;
        if (separator !== ",") throw new Error("invalid-json");
      }
      throw new Error("invalid-json");
    }
    if (text[index] === "[") {
      index++; whitespace(); if (text[index] === "]") { index++; return false; }
      while (index < text.length) {
        if (readValue()) return true;
        whitespace(); const separator = text[index++];
        if (separator === "]") return false;
        if (separator !== ",") throw new Error("invalid-json");
      }
      throw new Error("invalid-json");
    }
    while (index < text.length && !/[\s,}\]]/.test(text[index] ?? "")) index++;
    return false;
  };
  const duplicate = readValue(); whitespace();
  return duplicate || index !== text.length;
}

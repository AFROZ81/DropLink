export const TEXT_CONTENT_LIMITS = Object.freeze({ utf16CodeUnits: 10_000, utf8Bytes: 30_000 });

export interface ValidatedTextContent { readonly value: string; readonly utf8: Uint8Array; readonly utf16CodeUnits: number; }
export type ContentValidation = { readonly valid: true; readonly content: ValidatedTextContent } | { readonly valid: false; readonly reason: "empty" | "too_long" | "malformed_unicode" | "invalid_url" };

export function validateTextContent(value: string): ContentValidation {
  if (hasMalformedUnicode(value)) return { valid: false, reason: "malformed_unicode" };
  const utf16CodeUnits = value.length;
  if (utf16CodeUnits > TEXT_CONTENT_LIMITS.utf16CodeUnits) return { valid: false, reason: "too_long" };
  const utf8 = new TextEncoder().encode(value);
  if (utf8.byteLength > TEXT_CONTENT_LIMITS.utf8Bytes) return { valid: false, reason: "too_long" };
  return { valid: true, content: { value, utf8, utf16CodeUnits } };
}

export function validateLinkContent(value: string): ContentValidation {
  if (hasMalformedUnicode(value)) return { valid: false, reason: "malformed_unicode" };
  if (value.length === 0) return { valid: false, reason: "empty" };
  if (value.length > TEXT_CONTENT_LIMITS.utf16CodeUnits || new TextEncoder().encode(value).byteLength > TEXT_CONTENT_LIMITS.utf8Bytes)
    return { valid: false, reason: "too_long" };
  if (!isValidHttpUrl(value)) return { valid: false, reason: "invalid_url" };
  return { valid: true, content: { value, utf8: new TextEncoder().encode(value), utf16CodeUnits: value.length } };
}

export function isValidHttpUrl(value: string): boolean {
  if (!value || hasForbiddenUrlCharacter(value) || /%(?![0-9a-f]{2})/iu.test(value)) return false;
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return false;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.username || parsed.password) return false;
    // The original authority must be explicit and cannot contain parser-normalized separators.
    const authority = value.slice(value.indexOf("://") + 3).split(/[/?#]/u, 1)[0] ?? "";
    if (!authority || authority.startsWith(":") || authority.endsWith(":")) return false;
    if (authority.includes("@")) return false;
    const host = parsed.hostname.toLowerCase();
    if (host.startsWith("[")) {
      if (!/^\[[0-9a-f:.]+\]$/iu.test(host)) return false;
      const close = authority.indexOf("]");
      if (!authority.startsWith("[") || close < 0 || (authority.slice(close + 1) !== "" && !/^:\d{1,5}$/u.test(authority.slice(close + 1)))) return false;
    } else {
      const rawHost = authority.split(":", 1)[0] ?? "";
      if (rawHost.startsWith("[") || rawHost.includes("%")) return false;
      const asciiHost = host.endsWith(".") ? host.slice(0, -1) : host;
      const ipv4Parts = asciiHost.split(".");
      const ipv4 = ipv4Parts.length === 4 && ipv4Parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
      if (ipv4 && rawHost !== host) return false;
      if (/^[0-9.]+$/u.test(rawHost) && !ipv4) return false;
      const dns = asciiHost.length <= 253 && asciiHost.split(".").every((label) => label.length > 0 && label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label));
      if (!ipv4 && !dns) return false;
      if (authority.includes(":") && !/^\d{1,5}$/u.test(authority.slice(authority.lastIndexOf(":") + 1))) return false;
    }
    return true;
  } catch { return false; }
}

export function hasMalformedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function hasForbiddenUrlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x5c) return true;
  }
  return false;
}

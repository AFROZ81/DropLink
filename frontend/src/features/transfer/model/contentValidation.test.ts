import { describe, expect, it } from "vitest";
import { isValidHttpUrl, validateLinkContent, validateTextContent } from "./contentValidation";

describe("text content validation", () => {
  it("preserves exact multiline, whitespace, Unicode, emoji, and leading BOM content", () => {
    for (const value of ["", "  \n\t", "hello\r\nworld", "こんにちは 🌍", "\uFEFFtext"]) {
      const result = validateTextContent(value);
      expect(result.valid).toBe(true);
      if (result.valid) expect(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.content.utf8)).toBe(value);
    }
  });
  it("enforces exact UTF-16 and UTF-8 limits and rejects unpaired surrogates", () => {
    expect(validateTextContent("a".repeat(10_000)).valid).toBe(true);
    expect(validateTextContent("a".repeat(10_001)).valid).toBe(false);
    expect(validateTextContent("界".repeat(10_000)).valid).toBe(true);
    expect(validateTextContent("😀".repeat(5_001)).valid).toBe(false);
    expect(validateTextContent("\ud800").valid).toBe(false);
    expect(validateTextContent("\udc00").valid).toBe(false);
  });
});

describe("link validation", () => {
  it.each(["https://example.com/path?q=x#frag", "http://localhost:5173/", "https://192.168.1.1", "https://[2001:db8::1]:8443/x", "https://例え.テスト./"]) ("accepts %s", (value) => {
    expect(isValidHttpUrl(value)).toBe(true);
    const result = validateLinkContent(value);
    expect(result.valid && result.content.value).toBe(value);
  });
  it.each(["", "/relative", "example.com", "javascript:alert(1)", "https://user:pass@example.com", "https://bad host/", "https://example.com:99999", "https://example.com/%zz", "https:\\\\example.com", "http://example..com", "http://999.999.999.999", "http://127.1"]) ("rejects %s", (value) => {
    expect(isValidHttpUrl(value)).toBe(false);
  });
});

const pairingAttemptPattern = /^#join(?:=|&|%|$)/;

export type PairingFragmentResult = { readonly pairingCode: string | null; readonly recognized: boolean };

export function parsePairingFragment(hash: string): PairingFragmentResult {
  if (!pairingAttemptPattern.test(hash)) return { pairingCode: null, recognized: false };
  const match = /^#join=([0-9]{6})$/.exec(hash);
  return { pairingCode: match?.[1] ?? null, recognized: true };
}

export function cleanPairingFragment(location: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "state" | "replaceState">): PairingFragmentResult {
  const result = parsePairingFragment(location.hash);
  if (!result.recognized) return result;
  try {
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
    return result;
  } catch {
    return { pairingCode: null, recognized: true };
  }
}

export class PairingFragmentConsumer {
  private consumed = false;
  private value: string | null = null;

  consume(location: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "state" | "replaceState">): string | null {
    if (!this.consumed) {
      this.consumed = true;
      this.value = cleanPairingFragment(location, history).pairingCode;
    }
    return this.value;
  }
}

export function createPairingUrl(origin: string, pathname: string, code: string): string | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  try {
    const url = new URL(pathname || "/", origin);
    if (url.origin !== new URL(origin).origin || !["http:", "https:"].includes(url.protocol)) return null;
    url.search = "";
    url.hash = `join=${code}`;
    return url.href;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized.endsWith(".localhost");
}

export type HealthCheckResult =
  | { status: "healthy" }
  | {
      status: "unavailable";
      reason:
        | "http"
        | "invalid-response"
        | "network"
        | "timeout"
        | "cancelled";
    };

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

function discardResponseBody(response: Response): Promise<void> {
  return response.body?.cancel().catch(() => undefined) ?? Promise.resolve();
}

export async function checkBackendHealth(
  callerSignal?: AbortSignal,
): Promise<HealthCheckResult> {
  if (callerSignal?.aborted) {
    return { status: "unavailable", reason: "cancelled" };
  }

  const controller = new AbortController();
  let timedOut = false;

  const abortFromCaller = () => controller.abort();
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, HEALTH_CHECK_TIMEOUT_MS);

  const interruption = (): HealthCheckResult | null => {
    if (callerSignal?.aborted) {
      return { status: "unavailable", reason: "cancelled" };
    }

    if (timedOut) {
      return { status: "unavailable", reason: "timeout" };
    }

    return null;
  };

  try {
    const response = await fetch("/health", {
      method: "GET",
      headers: { Accept: "text/plain" },
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });

    const interruptedBeforeValidation = interruption();
    if (interruptedBeforeValidation) {
      await discardResponseBody(response);
      return interruptedBeforeValidation;
    }

    if (response.status !== 200) {
      await discardResponseBody(response);
      return { status: "unavailable", reason: "http" };
    }

    const mediaType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();

    if (mediaType !== "text/plain") {
      await discardResponseBody(response);
      return { status: "unavailable", reason: "invalid-response" };
    }

    const body = await response.text();
    const interruptedAfterBody = interruption();
    if (interruptedAfterBody) {
      return interruptedAfterBody;
    }

    if (body !== "Healthy") {
      return { status: "unavailable", reason: "invalid-response" };
    }

    return { status: "healthy" };
  } catch {
    return (
      interruption() ?? { status: "unavailable", reason: "network" }
    );
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

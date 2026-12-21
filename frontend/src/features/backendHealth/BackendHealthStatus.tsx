import { useEffect, useRef, useState } from "react";
import { checkBackendHealth } from "./healthCheck";

type ViewState = "idle" | "checking" | "healthy" | "unavailable";

const statusText: Record<ViewState, string> = {
  idle: "Backend status has not been checked.",
  checking: "Checking backend...",
  healthy: "Backend is available.",
  unavailable:
    "Backend is unavailable. Confirm the local API is running, then retry.",
};

function BackendHealthStatus() {
  const [state, setState] = useState<ViewState>("idle");
  const requestId = useRef(0);
  const activeController = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      requestId.current += 1;
      activeController.current?.abort();
      activeController.current = null;
    },
    [],
  );

  async function runCheck() {
    if (activeController.current) {
      return;
    }

    const currentRequestId = ++requestId.current;
    const controller = new AbortController();
    activeController.current = controller;
    setState("checking");

    try {
      const result = await checkBackendHealth(controller.signal);

      if (requestId.current !== currentRequestId || controller.signal.aborted) {
        return;
      }

      if (result.status === "healthy") {
        setState("healthy");
      } else if (result.reason === "cancelled") {
        setState("idle");
      } else {
        setState("unavailable");
      }
    } catch {
      if (
        requestId.current === currentRequestId &&
        !controller.signal.aborted
      ) {
        setState("unavailable");
      }
    } finally {
      if (requestId.current === currentRequestId) {
        activeController.current = null;
      }
    }
  }

  return (
    <section aria-label="Service status" className="dl-service-status">
      <span className={`dl-service-status__dot dl-service-status__dot--${state}`} aria-hidden="true" />
      <p
        id="backend-health-title"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="dl-service-status__text"
      >
        {statusText[state]}
      </p>
      <button
        type="button"
        onClick={runCheck}
        disabled={state === "checking"}
        className="dl-service-status__action"
      >
        {state === "checking"
          ? "Checking..."
          : state === "unavailable"
            ? "Retry check"
            : "Check backend"}
      </button>
    </section>
  );
}

export default BackendHealthStatus;

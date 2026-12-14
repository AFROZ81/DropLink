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
    <section
      aria-labelledby="backend-health-title"
      className="mt-8 w-full rounded-2xl border border-slate-200 bg-white p-5 text-left sm:p-6"
    >
      <h2
        id="backend-health-title"
        className="text-lg font-semibold text-slate-950"
      >
        Backend connectivity
      </h2>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="mt-2 text-sm leading-6 text-slate-700"
      >
        {statusText[state]}
      </p>
      <button
        type="button"
        onClick={runCheck}
        disabled={state === "checking"}
        className="mt-4 min-h-11 rounded-lg bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60"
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

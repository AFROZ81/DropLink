import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";

const realtimeMock = vi.hoisted(() => ({ start: vi.fn() }));

vi.mock("./features/session/realtime/sessionRealtimeClient", () => ({
  SessionRealtimeClient: class {
    start(options: { sessionId: string }) {
      realtimeMock.start(options);
      return Promise.resolve({ connected: false, failure: "connection_failed" });
    }
    stop() { return Promise.resolve(true); }
  },
}));

const sessionId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const pendingParticipantId = "33333333-3333-4333-8333-333333333333";
const created = { sessionId, participantId, credential: "A".repeat(43), pairingCode: "001234", expiresAt: "2030-01-01T00:05:00Z", status: "WaitingForPeer" };
let statusPayload: Record<string, unknown>;
const statusResponse = () => new Response(JSON.stringify(statusPayload), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => { vi.stubGlobal("RTCPeerConnection", class TestPeerConnection {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("App", () => {
  it("loads the real application import path and renders unsupported guidance when TextEncoder is absent", async () => {
    const nativeTextEncoder = globalThis.TextEncoder;
    vi.stubGlobal("TextEncoder", undefined);
    vi.resetModules();
    try {
      const { default: AppWithoutTextEncoder } = await import("./App");
      const signaling = await import("./features/session/realtime/sessionRealtimeContracts");
      const binaryCodec = await import("./features/transfer/protocol/binaryFrameCodec");
      render(<StrictMode><AppWithoutTextEncoder /></StrictMode>);
      expect(screen.getByRole("alert")).toHaveTextContent(/UTF-8 text encoding/);
      expect(screen.getByRole("button", { name: "Create session" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Join session" })).toBeDisabled();
      expect(signaling.parseSessionSignalingEvent("OfferReceived", {
        sessionId, negotiationId: "44444444-4444-4444-8444-444444444444", senderParticipantId: "55555555-5555-4555-8555-555555555555", sdp: "v=0\r\n",
      }, sessionId)).toBeNull();
      expect(binaryCodec.encodeBinaryChunkFrame({ sessionId, transferId: "66666666-6666-4666-8666-666666666666", sequence: 0, offset: 0n,
        payload: new Uint8Array([1]) })).toBeNull();
      expect(binaryCodec.decodeBinaryChunkFrame(new ArrayBuffer(56))).toEqual({ valid: false, failure: "invalid_frame" });
    } finally {
      vi.stubGlobal("TextEncoder", nativeTextEncoder);
      vi.resetModules();
    }
  });

  it("renders the DropLink heading and tagline", () => {
    window.history.replaceState({ retained: true }, "", "/?source=test#join=001234");
    render(<StrictMode><App /></StrictMode>);

    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "DropLink",
      }),
    ).toBeInTheDocument();

    expect(screen.getByRole("heading", { name: "Connect. Share. Done." })).toBeInTheDocument();
    expect(screen.getByText("Secure cross-device sharing")).toBeInTheDocument();
    expect(screen.getByText("Share files, text and links between connected devices.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create session" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Join session" })).toBeInTheDocument();
    expect(screen.getByLabelText("Pairing code")).toHaveValue("001234");
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/?source=test");
    expect(window.history.state).toEqual({ retained: true });
    expect(realtimeMock.start).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/");
    expect(screen.getByRole("list", { name: "How DropLink works" })).toBeInTheDocument();
    expect(screen.getByText("Backend status has not been checked.")).toBeInTheDocument();
  });

  it("shows the capability limitation and blocks session API requests in an unsupported browser", () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<StrictMode><App /></StrictMode>);

    expect(screen.getByRole("alert")).toHaveTextContent(/DropLink needs .*WebRTC/);
    expect(screen.getByRole("button", { name: "Create session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Join session" })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText("Pairing code").closest("form")!);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("creates and reconciles a backend-shaped creator session without resetting health in StrictMode", async () => {
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const createPayload = {
      sessionId,
      participantId,
      credential: "A".repeat(43),
      pairingCode: "001234",
      expiresAt,
      status: "WaitingForPeer",
    };
    const authoritativeStatus = {
      sessionId,
      status: "WaitingForPeer",
      participantId,
      role: "Creator",
      permission: "Approved",
      createdAt: new Date().toISOString(),
      revision: 1,
      pendingParticipantId: null,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false },
      recovery: null,
      recoveryRetryEligible: true,
    };
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const responseStatuses: number[] = [];
    const respond = (body: string, status: number, contentType: string) => {
      const response = new Response(body, { status, headers: { "Content-Type": contentType } });
      responseStatuses.push(response.status);
      return response;
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "/health") {
        return respond("Healthy", 200, "text/plain");
      }
      if (url === "/api/sessions" && init?.method === "POST") {
        return respond(JSON.stringify(createPayload), 201, "application/json");
      }
      if (url === `/api/sessions/${sessionId}` && init?.method === "GET") {
        return respond(JSON.stringify(authoritativeStatus), 200, "application/json");
      }
      throw new Error("Unexpected test request");
    }));

    render(<StrictMode><App /></StrictMode>);
    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));
    expect(await screen.findByText("Backend is available.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Create session" }));

    expect(await screen.findByRole("heading", { name: "Waiting for another device" })).toBeInTheDocument();
    expect(screen.getByLabelText("Pairing code")).toHaveTextContent("001234");
    expect(screen.getByText(/Code valid for about/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeEnabled();
    expect(screen.getByText("Backend is available.")).toBeInTheDocument();

    await waitFor(() => expect(realtimeMock.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId })));
    expect(calls.map(({ url }) => url)).toEqual(["/health", "/api/sessions", `/api/sessions/${sessionId}`]);
    expect(responseStatuses).toEqual([200, 201, 200]);
    expect(calls[1]?.init?.method).toBe("POST");
    expect(calls[2]?.init?.method).toBe("GET");
    expect(new Headers(calls[2]?.init?.headers).get("Authorization")).toBe(`Bearer ${createPayload.credential}`);
    expect(document.body.textContent).not.toContain(createPayload.credential);
  });

  it("routes an authoritative creator pairing request to approval and then connection status", async () => {
    statusPayload = { sessionId, participantId, role: "Creator", permission: "Approved", status: "AwaitingApproval",
      createdAt: "2030-01-01T00:00:00Z", revision: 2, pendingParticipantId,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false }, recovery: null, recoveryRetryEligible: true };
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url === "/api/sessions") return new Response(JSON.stringify(created), { status: 201, headers: { "Content-Type": "application/json" } });
      if (url.endsWith("/approve")) {
        statusPayload = { ...statusPayload, status: "Connecting", pendingParticipantId: null, revision: 3 };
        return statusResponse();
      }
      if (url === `/api/sessions/${sessionId}`) return statusResponse();
      throw new Error("Unexpected test request");
    }));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    expect(await screen.findByRole("heading", { name: /Someone entered your pairing code/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve connection" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approve connection" }));
    expect(await screen.findByRole("heading", { name: "Preparing the connection" })).toBeInTheDocument();
    const approvalCall = calls.find((call) => call.url.endsWith("/approve"));
    expect(JSON.parse(String(approvalCall?.init?.body))).toEqual({ pendingParticipantId });
    await waitFor(() => expect(screen.getByText(/peer connection setup is not yet confirmed/i)).toBeInTheDocument());
    expect(screen.queryByText(/transfer progress/i)).not.toBeInTheDocument();
  });

  it.each([["2", "Wait about 2 seconds"], ["not-a-duration", "Wait a little before trying again"]])(
    "renders sanitized rate-limit guidance for Retry-After %s",
    async (retryAfter, expected) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "rate_limit_exceeded", detail: "PRIVATE-RESPONSE" }), {
        status: 429,
        headers: { "Content-Type": "application/problem+json", "Retry-After": retryAfter },
      })));
      render(<App />);
      fireEvent.click(screen.getByRole("button", { name: "Create session" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(expected);
      expect(document.body.textContent).not.toContain("PRIVATE-RESPONSE");
      expect(document.body.textContent).not.toMatch(/credential|ticket/i);
    },
  );
});

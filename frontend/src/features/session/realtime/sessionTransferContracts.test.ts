import { describe, expect, it } from "vitest";
import { parseSessionTransferNotification } from "./sessionRealtimeContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";
describe("transfer SignalR event contracts", () => {
  it("accepts string transfer kinds and distinct revision fields", () => {
    expect(parseSessionTransferNotification("TransferRequested", { sessionId, transferId, sessionRevision: 4, transferRevision: 1,
      kind: "File", declaredBytes: 0, fileName: "empty.bin" }, sessionId)).toMatchObject({ event: "TransferRequested", kind: "File", sessionRevision: 4 });
    expect(parseSessionTransferNotification("TransferRequested", { sessionId, transferId, sessionRevision: 4, transferRevision: 1,
      kind: 0, declaredBytes: 0 }, sessionId)).toBeNull();
  });
  it("validates state and progress notifications without treating them as authority", () => {
    expect(parseSessionTransferNotification("TransferProgress", { sessionId, transferId, sessionRevision: 5, transferRevision: 2,
      receivedBytes: 10, declaredBytes: 20 }, sessionId)?.event).toBe("TransferProgress");
    expect(parseSessionTransferNotification("TransferProgress", { sessionId, transferId, sessionRevision: -1, transferRevision: 2,
      receivedBytes: 10, declaredBytes: 20 }, sessionId)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { planTransferSizing, readNegotiatedMessageLimit } from "./transferProtocolConstants";

describe("negotiated DataChannel message sizing", () => {
  it("distinguishes finite, unlimited, unavailable and invalid native limits", () => {
    expect(readNegotiatedMessageLimit(65_536)).toEqual({ kind: "finite", bytes: 65_536 });
    expect(readNegotiatedMessageLimit(Number.POSITIVE_INFINITY)).toEqual({ kind: "unlimited" });
    expect(readNegotiatedMessageLimit(undefined)).toEqual({ kind: "unavailable" });
    expect(readNegotiatedMessageLimit(0)).toEqual({ kind: "invalid" });
    expect(readNegotiatedMessageLimit(Number.NaN)).toEqual({ kind: "invalid" });
    expect(readNegotiatedMessageLimit(1.5)).toEqual({ kind: "finite", bytes: 1 });
    expect(readNegotiatedMessageLimit(0.5)).toEqual({ kind: "invalid" });
  });

  it("subtracts the header, handles zero bytes and rejects insufficient limits or excess chunks", () => {
    expect(planTransferSizing({ kind: "finite", bytes: 1024 }, 1024, 200)).toMatchObject({ supported: true, maximumPayloadBytes: 968, requiredChunkCount: 2 });
    expect(planTransferSizing({ kind: "finite", bytes: 1024 }, 0)).toMatchObject({ supported: true, requiredChunkCount: 0 });
    expect(planTransferSizing({ kind: "unavailable" }, 1, 0)).toEqual({ supported: false, failure: "message_size_unavailable" });
    expect(planTransferSizing({ kind: "finite", bytes: 56 }, 1, 0)).toEqual({ supported: false, failure: "payload_does_not_fit" });
    expect(planTransferSizing({ kind: "finite", bytes: 100 }, 1, 101)).toEqual({ supported: false, failure: "control_does_not_fit" });
    expect(planTransferSizing({ kind: "finite", bytes: 57 }, 8193, 0)).toEqual({ supported: false, failure: "chunk_count_exceeded" });
    expect(planTransferSizing({ kind: "unlimited" }, 104_857_600, 200)).toMatchObject({ supported: true, maximumPayloadBytes: 16_384, requiredChunkCount: 6_400 });
  });
});

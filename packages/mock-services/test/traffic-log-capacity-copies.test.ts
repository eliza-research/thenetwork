import { describe, expect, it } from "vitest";
import { TrafficLog } from "@vibestack/thenetwork/traffic.ts";

const input = {
  simTimeMs: 1, sessionId: "s1", service: "stripe" as const, method: "GET",
  path: "/v1/charges", status: 200, latencyMs: 1,
  requestSummary: { note: "original" }, responseSummary: {},
};

describe("TrafficLog capacity and copies", () => {
  it("non-finite capacity falls back instead of throwing", () => {
    expect(new TrafficLog(Number.NaN).stats().capacity).toBe(10_000);
    expect(new TrafficLog(Number.POSITIVE_INFINITY).stats().capacity).toBe(10_000);
  });
  it("mutating returned or queried entries does not rewrite the log", () => {
    const log = new TrafficLog(100);
    const recorded = log.record(input);
    recorded.path = "/mutated";
    (recorded.requestSummary as { note: string }).note = "mutated";
    const queried = log.query({});
    expect(queried[0]?.path).toBe("/v1/charges");
    expect((queried[0]?.requestSummary as { note: string }).note).toBe("original");
    queried[0]!.path = "/mutated-again";
    expect(log.query({})[0]?.path).toBe("/v1/charges");
  });
});

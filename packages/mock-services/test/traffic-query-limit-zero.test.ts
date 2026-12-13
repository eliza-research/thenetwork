import { describe, expect, it } from "vitest";
import { TrafficLog } from "../src/traffic.ts";
describe("TrafficLog.query limit", () => {
  it("honours an explicit zero limit", () => {
    const log = new TrafficLog(100);
    log.record({
      simTimeMs: 0, sessionId: "s", service: "twilio", method: "GET", path: "/x",
      status: 200, latencyMs: 1, requestSummary: {}, responseSummary: {},
    } as never);
    expect(log.query({ limit: 0 })).toEqual([]);
    expect(log.query({ limit: 1 })).toHaveLength(1);
  });
});

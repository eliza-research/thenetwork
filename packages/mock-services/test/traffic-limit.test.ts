import { describe, expect, it } from "vitest";
import { TrafficLog } from "../src/traffic.ts";

function seed(log: TrafficLog, count: number): void {
  for (let i = 0; i < count; i += 1) {
    log.record({
      simTimeMs: i,
      sessionId: "s1",
      service: "stripe",
      method: "GET",
      path: "/v1/charges",
      status: 200,
      latencyMs: 1,
      requestSummary: {},
      responseSummary: {},
    });
  }
}

describe("TrafficLog.query limit handling", () => {
  it("falls back to the default limit for a non-numeric limit instead of returning the whole buffer", () => {
    const log = new TrafficLog(10_000);
    seed(log, 300);

    const entries = log.query({ limit: Number("abc") });
    expect(entries).toHaveLength(200);
    expect(entries[0]?.seq).toBe(101);
    expect(entries.at(-1)?.seq).toBe(300);
  });

  it("still honours explicit limits and the 2000 cap", () => {
    const log = new TrafficLog(10_000);
    seed(log, 300);

    expect(log.query({ limit: 5 })).toHaveLength(5);
    expect(log.query({ limit: 999_999 })).toHaveLength(300);
    expect(log.query({})).toHaveLength(200);
    // An explicit zero (or negative) limit asks for no entries at all.
    expect(log.query({ limit: 0 })).toEqual([]);
    expect(log.query({ limit: -3 })).toEqual([]);
  });
});

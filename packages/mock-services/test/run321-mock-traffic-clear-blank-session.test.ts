import { describe, expect, test } from "vitest";
import { TrafficLog } from "../src/traffic.ts";

describe("mock-traffic-clear-blank-session", () => {
  test("mock-traffic-clear-blank-session", () => {
    const log = new TrafficLog(100);
    const entry = (sessionId: string) => ({ simTimeMs: 0, sessionId, service: "yc", method: "GET", path: "/", status: 200, latencyMs: 1, requestSummary: {}, responseSummary: {} }) as never;
    log.record(entry("s1")); log.record(entry("s2"));
    log.clear("");
    expect(log.query()).toHaveLength(2);
    log.clear("s1");
    expect(log.query()).toHaveLength(1);
    log.clear();
    expect(log.query()).toHaveLength(0);
  });
});

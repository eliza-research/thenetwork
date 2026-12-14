import { describe, expect, test } from "vitest";
import { TrafficLog } from "../src/traffic.ts";

describe("mock-traffic-record-copies", () => {
  test("mock-traffic-record-copies", () => {
    const log = new TrafficLog();
    const hooks = ["w1"];
    log.record({ simTimeMs: 0, sessionId: "s", service: "x", method: "GET", path: "/a", status: 200, latencyMs: 1, requestSummary: {}, responseSummary: {}, webhookTriggered: hooks });
    hooks.push("w2");
    expect(log.query()[0]?.webhookTriggered).toEqual(["w1"]);
  });
});

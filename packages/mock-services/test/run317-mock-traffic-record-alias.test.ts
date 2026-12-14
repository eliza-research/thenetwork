import { describe, expect, test } from "vitest";
import { TrafficLog } from "../src/traffic.ts";

describe("mock-traffic-record-alias", () => {
  test("mock-traffic-record-alias", () => {
    const log = new TrafficLog(100);
    const webhooks = ["a"]; const rateLimit = { limit: 10, remaining: 9, resetAtSec: 1 };
    log.record({ simTimeMs: 0, sessionId: "s", service: "tiles" as never, method: "GET", path: "/", status: 200, latencyMs: 1, requestSummary: {}, responseSummary: {}, rateLimit, webhookTriggered: webhooks });
    webhooks.push("b"); rateLimit.remaining = 0;
    expect(log.query()[0]?.webhookTriggered).toEqual(["a"]);
    expect(log.query()[0]?.rateLimit?.remaining).toBe(9);
  });
});

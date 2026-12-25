import { describe, expect, test } from "vitest";
import { opsConfigFromEnv } from "./ops.ts";

const base = { env: "dev", build: "t", deployed: false };

describe("opsConfigFromEnv count thresholds", () => {
  test("a fractional count or interval is refused, not rounded into a threshold", () => {
    expect(() => opsConfigFromEnv({ ALERT_OUTBOUND_BACKLOG: "1.5" }, base)).toThrow(/ALERT_OUTBOUND_BACKLOG must be a whole number/);
    expect(() => opsConfigFromEnv({ ALERT_MAX_PER_HOUR: "2.5" }, base)).toThrow(/ALERT_MAX_PER_HOUR must be a whole number/);
    expect(() => opsConfigFromEnv({ OPS_EVERY_MS: "10000.5" }, base)).toThrow(/OPS_EVERY_MS must be a whole number/);
  });
  test("whole counts and fractional rates still read as stated", () => {
    const c = opsConfigFromEnv({ ALERT_OUTBOUND_BACKLOG: "50", ALERT_SEND_FAILURE_RATE: "0.025" }, base);
    expect(c.outboundBacklog).toBe(50);
    expect(c.sendFailureRate).toBe(0.025);
  });
});

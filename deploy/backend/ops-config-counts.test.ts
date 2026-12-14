import { describe, expect, test } from "vitest";
import { opsConfigFromEnv } from "./ops.ts";

const base = { env: "test", build: "test", deployed: false, warn: (line: string) => { throw new Error(line); } };

describe("opsConfigFromEnv counts", () => {
  test("a fractional or non-decimal count is refused", () => {
    expect(() => opsConfigFromEnv({ ALERT_SEND_FAILURE_MIN: "2.5" }, base)).toThrow(/ALERT_SEND_FAILURE_MIN/);
    expect(() => opsConfigFromEnv({ ALERT_OUTBOUND_BACKLOG: "0x32" }, base)).toThrow(/ALERT_OUTBOUND_BACKLOG/);
    expect(() => opsConfigFromEnv({ ALERT_MAX_PER_HOUR: "1.2e1" }, base)).toThrow(/ALERT_MAX_PER_HOUR/);
    expect(() => opsConfigFromEnv({ ALERT_SEND_FAILURE_RATE: "0x1" }, base)).toThrow(/ALERT_SEND_FAILURE_RATE/);
  });

  test("plain counts and fractional rates still read", () => {
    const config = opsConfigFromEnv(
      { ALERT_SEND_FAILURE_MIN: "7", ALERT_OUTBOUND_BACKLOG: "60", ALERT_SEND_FAILURE_RATE: "0.05", COST_BUDGET_WARN_SHARE: ".5" },
      base,
    );
    expect(config.sendFailureMin).toBe(7);
    expect(config.outboundBacklog).toBe(60);
    expect(config.sendFailureRate).toBe(0.05);
    expect(config.budgetWarnShare).toBe(0.5);
  });
});

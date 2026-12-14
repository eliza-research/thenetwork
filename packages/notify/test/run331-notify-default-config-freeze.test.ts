import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/scheduler.ts";

describe("notify-default-config-freeze", () => {
  test("notify-default-config-freeze", () => {
    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true); expect(() => { (DEFAULT_CONFIG as { weeklyCap: number }).weeklyCap = 99; }).toThrow();
    expect(DEFAULT_CONFIG.weeklyCap).toBe(2); expect(DEFAULT_CONFIG.urgentDelayMs).toBe(5 * 60_000);
  });
});

import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, resolveCapital } from "../src/config.ts";

describe("resolveCapital copies", () => {
  test("mutating a resolved config does not rewrite the defaults", () => {
    const resolved = resolveCapital();
    resolved.credit.vouch = 999;
    resolved.levers.effortThresholds[0] = 999;
    resolved.antiGaming.categorySoftN.vouch = 999;
    expect(DEFAULT_CAPITAL.credit.vouch).toBe(10);
    expect(DEFAULT_CAPITAL.levers.effortThresholds[0]).toBe(15);
    expect(DEFAULT_CAPITAL.antiGaming.categorySoftN.vouch).toBe(3);
    expect(resolveCapital().credit.vouch).toBe(10);
  });

  test("mutating a resolved config does not rewrite the caller's input array", () => {
    const thresholds: [number, number, number] = [1, 2, 3];
    const resolved = resolveCapital({ levers: { effortThresholds: thresholds } });
    resolved.levers.effortThresholds[0] = 777;
    expect(thresholds[0]).toBe(1);
    expect(resolved.levers.effortThresholds).toEqual([777, 2, 3]);
  });

  test("overrides still apply and invalid values still throw", () => {
    expect(resolveCapital({ credit: { vouch: 5 } }).credit.vouch).toBe(5);
    expect(() => resolveCapital({ credit: { vouch: -1 } })).toThrow(/capital config/);
  });
});

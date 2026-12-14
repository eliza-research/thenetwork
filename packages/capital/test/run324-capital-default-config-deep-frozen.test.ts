import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, resolveCapital } from "../src/config.ts";

describe("capital-default-config-deep-frozen", () => {
  test("capital-default-config-deep-frozen", () => {
    expect(() => { (DEFAULT_CAPITAL.credit as { vouch: number }).vouch = 999; }).toThrow(); expect(DEFAULT_CAPITAL.credit.vouch).toBe(10); expect(() => (DEFAULT_CAPITAL.levers.effortThresholds as number[]).push(999)).toThrow();
    expect(resolveCapital().credit.vouch).toBe(10); expect(resolveCapital({ credit: { vouch: 3 } } as never).credit.vouch).toBe(3);
  });
});

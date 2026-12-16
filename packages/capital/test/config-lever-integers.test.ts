import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital lever config integers", () => {
  test("fractional lever counts are refused at resolve time", () => {
    expect(() => resolveCapital({ levers: { vouch: { perGood: 0.5 } } })).toThrow(/levers\.vouch\.perGood/);
    expect(() => resolveCapital({ levers: { vouch: { base: 2.5 } } })).toThrow(/levers\.vouch\.base/);
    expect(() => resolveCapital({ levers: { vouch: { periodDays: 30.5 } } })).toThrow(/periodDays/);
    expect(() => resolveCapital({ levers: { reach: { step: 1.5 } } })).toThrow(/levers\.reach\.step/);
  });
  test("whole-number lever overrides still resolve", () => {
    expect(resolveCapital({ levers: { vouch: { base: 3 } } }).levers.vouch.base).toBe(3);
  });
});

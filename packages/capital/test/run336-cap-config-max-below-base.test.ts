import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-max-below-base", () => {
  test("cap-config-max-below-base", () => {
    expect(() => resolveCapital({ levers: { vouch: { base: 5, max: 2 } } })).toThrow(/levers\.vouch\.max/);
    expect(() => resolveCapital({ levers: { reach: { base: 16, max: 8 } } })).toThrow(/levers\.reach\.max/);
    expect(resolveCapital({ levers: { vouch: { base: 2, max: 5 } } }).levers.vouch.max).toBe(5);
  });
});

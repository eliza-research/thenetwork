import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital-config-lever-max-below-base", () => {
  test("capital-config-lever-max-below-base", () => {
    expect(() => resolveCapital({ levers: { vouch: { base: 5, max: 2 } } } as never)).toThrow(/levers\.vouch\.max/);
    expect(() => resolveCapital({ levers: { reach: { base: 16, max: 8 } } } as never)).toThrow(/levers\.reach\.max/);
    expect(resolveCapital().levers.vouch.max).toBe(5);
  });
});

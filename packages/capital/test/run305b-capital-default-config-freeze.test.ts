import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL } from "../src/config.ts";

describe("default capital config", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_CAPITAL)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CAPITAL.credit)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CAPITAL.antiGaming.categorySoftN)).toBe(true);
    expect(() => { (DEFAULT_CAPITAL.credit as { vouch: number }).vouch = 999; }).toThrow(TypeError);
  });
});

import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-after-abuse-above-base", () => {
  test("cap-config-after-abuse-above-base", () => {
    expect(() => resolveCapital({ levers: { reach: { base: 8, afterAbuse: 12, max: 16 } } })).toThrow(/afterAbuse/);
    expect(resolveCapital({ levers: { reach: { base: 8, afterAbuse: 4 } } }).levers.reach.afterAbuse).toBe(4);
  });
});

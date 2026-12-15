import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-per-good-lost-zero", () => {
  test("cap-config-per-good-lost-zero", () => {
    expect(() => resolveCapital({ levers: { vouch: { perGood: 0 } } })).toThrow(/perGood/);
    expect(() => resolveCapital({ levers: { vouch: { perLost: 0 } } })).toThrow(/perLost/);
    expect(resolveCapital({ levers: { vouch: { perGood: 2 } } }).levers.vouch.perGood).toBe(2);
  });
});

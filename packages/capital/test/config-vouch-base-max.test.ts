import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital vouch base and max", () => {
  test("a vouch base above its max is refused at resolve time", () => {
    expect(() => resolveCapital({ levers: { vouch: { base: 6 } } })).toThrow(/levers\.vouch\.base/);
    expect(() => resolveCapital({ levers: { vouch: { max: 1 } } })).toThrow(/levers\.vouch\.base/);
  });

  test("a vouch base at or below its max still resolves", () => {
    expect(resolveCapital({ levers: { vouch: { base: 5 } } }).levers.vouch.base).toBe(5);
    expect(resolveCapital({ levers: { vouch: { base: 3, max: 4 } } }).levers.vouch.max).toBe(4);
  });
});

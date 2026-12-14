import { describe, expect, it } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("resolveCapital cross-field boundaries", () => {
  it("a base or after-abuse reach above the max is refused", () => {
    expect(() => resolveCapital({ levers: { reach: { base: 99 } } })).toThrow();
    expect(() => resolveCapital({ levers: { reach: { afterAbuse: 99 } } })).toThrow();
    expect(() => resolveCapital({ levers: { vouch: { base: 99 } } })).toThrow();
    expect(() => resolveCapital({ detection: { ringMaxSize: 99 } })).toThrow();
    expect(resolveCapital()).toBeDefined();
  });
});

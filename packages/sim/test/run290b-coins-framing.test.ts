import { describe, expect, it } from "vitest";
import { Coins } from "../src/coins.ts";
describe("Coins key framing", () => {
  it("distinguishes NUL-shifted meaning/instance pairs", () => {
    const coins = new Coins();
    const a = coins.key("a\u0000b", "c");
    const b = coins.key("a", "b\u0000c");
    expect(a).not.toBe(b);
    expect(coins.key("a\u0000b", "c")).toBe(a);
  });
});

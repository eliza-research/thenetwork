import { describe, expect, test } from "vitest";
import { Coins, signature } from "../src/coins.ts";

describe("participant signature identity", () => {
  test("a repeated participant id keeps the same signature", () => {
    expect(signature(["b", "a", "a"])).toBe(signature(["a", "b"]));
    expect(signature(["a", "a"])).toBe("a");
  });

  test("different participant sets keep different signatures and coin keys", () => {
    expect(signature(["a", "b"])).not.toBe(signature(["a", "c"]));
    const coins = new Coins();
    expect(coins.key("plan", signature(["b", "a", "a"]))).toBe(coins.key("plan", signature(["a", "b"])));
    expect(coins.key("plan", signature(["a", "c"]))).not.toBe(coins.key("plan", signature(["a", "b"])));
  });
});

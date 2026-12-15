import { describe, expect, test } from "vitest";
import { Coins } from "../src/coins.ts";

describe("sim-coins-nul-key-collision", () => {
  test("sim-coins-nul-key-collision", () => {
    { const coins = new Coins(); const a = coins.key("a\u0000b", "c"); const b = coins.key("a", "b\u0000c"); expect(a).not.toBe(b); }
    { const coins = new Coins(); expect(coins.key("meal", "one")).toBe(coins.key("meal", "one")); expect(coins.key("meal", "one")).not.toBe(coins.key("meal", "two")); }
  });
});

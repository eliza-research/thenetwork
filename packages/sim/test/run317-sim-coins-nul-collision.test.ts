import { describe, expect, test } from "vitest";
import { Coins } from "../src/coins.ts";

describe("sim-coins-nul-collision", () => {
  test("sim-coins-nul-collision", () => {
    const coins = new Coins();
    expect(coins.key("a\u0000b", "c")).not.toBe(coins.key("a", "b\u0000c"));
  });
});

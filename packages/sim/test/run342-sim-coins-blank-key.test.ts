import { describe, expect, test } from "vitest";
import { Coins } from "../src/coins.ts";

describe("sim-coins-blank-key", () => {
  test("sim-coins-blank-key", () => {
    { const coins = new Coins(); expect(() => coins.key("", "x")).toThrow(/meaning/); expect(() => coins.key("m", "  ")).toThrow(/instance/); }
    { const coins = new Coins(); expect(coins.key("m", "x")).toBe("m#0"); expect(coins.key("m", "x")).toBe("m#0"); }
  });
});

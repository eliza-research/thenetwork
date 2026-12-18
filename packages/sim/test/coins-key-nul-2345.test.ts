import { describe, expect, test } from "vitest";
import { Coins } from "../src/coins.ts";

describe("Coins.key identity", () => {
  test("a NUL inside one part does not forge another split", () => {
    const coins = new Coins();
    const first = coins.key("a\u0000b", "c");
    const second = coins.key("a", "b\u0000c");
    expect(second).not.toBe(first);
    expect(second).toBe("a#0");
  });
  test("the same meaning and instance still returns the same key", () => {
    const coins = new Coins();
    expect(coins.key("meet", "m1")).toBe("meet#0");
    expect(coins.key("meet", "m1")).toBe("meet#0");
    expect(coins.key("meet", "m2")).toBe("meet#1");
  });
});

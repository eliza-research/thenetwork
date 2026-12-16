import { describe, expect, it } from "vitest";
import { Coins, signature } from "../src/coins.ts";

describe("signature", () => {
  it("names the same participant set however often a member is listed", () => {
    expect(signature(["b", "a", "a"])).toBe(signature(["a", "b"]));
    expect(signature(["a", "a"])).toBe("a");
  });

  it("still separates different participant sets, order aside", () => {
    expect(signature(["b", "a"])).toBe("a,b");
    expect(signature(["a", "c"])).not.toBe(signature(["a", "b"]));
    expect(signature([])).toBe("");
  });

  it("gives a duplicated listing the same coin as the plain set", () => {
    const coins = new Coins();
    const plain = coins.key(`meet|${signature(["a", "b"])}|d1`, "m1");
    const duplicated = coins.key(`meet|${signature(["b", "a", "b"])}|d1`, "m2");
    expect(duplicated.split("#")[0]).toBe(plain.split("#")[0]);
  });
});

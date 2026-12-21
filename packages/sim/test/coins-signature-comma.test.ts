import { describe, expect, test } from "vitest";
import { signature } from "../src/coins.ts";

describe("signature", () => {
  test("different id sets do not collide through commas inside ids", () => {
    expect(signature(["a,b", "c"])).not.toBe(signature(["a", "b,c"]));
    expect(signature([])).not.toBe(signature([""]));
  });
  test("order still does not matter", () => {
    expect(signature(["b", "a"])).toBe(signature(["a", "b"]));
    expect(signature(["a"])).not.toBe(signature(["a", "a"]));
  });
});

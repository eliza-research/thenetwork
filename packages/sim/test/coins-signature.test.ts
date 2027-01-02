import { describe, expect, test } from "vitest";
import { signature } from "../src/coins.ts";

describe("signature", () => {
  test("different id sets do not collide through the separator", () => {
    expect(signature(["a,b", "c"])).not.toBe(signature(["a", "b,c"]));
    expect(signature(["a", "b"])).toBe(signature(["b", "a"]));
    expect(signature([])).not.toBe(signature([""]));
  });
});

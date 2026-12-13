import { describe, expect, it } from "vitest";
import { signature } from "../src/coins.ts";
describe("signature", () => {
  it("distinguishes id sets that join to the same text", () => {
    expect(signature(["a,b", "c"])).not.toBe(signature(["a", "b,c"]));
    expect(signature(["b", "a"])).toBe(signature(["a", "b"]));
  });
});

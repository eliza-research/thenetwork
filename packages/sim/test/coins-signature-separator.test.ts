import { describe, expect, test } from "vitest";
import { signature } from "../src/coins.ts";

describe("signature", () => {
  test("a comma inside one id does not forge another set's signature", () => {
    expect(signature(["a,b", "c"])).not.toBe(signature(["a", "b,c"]));
    expect(signature(["a%2Cb", "c"])).not.toBe(signature(["a,b", "c"]));
  });

  test("order does not matter and plain ids keep their spelling", () => {
    expect(signature(["b", "a"])).toBe(signature(["a", "b"]));
    expect(signature(["b", "a"])).toBe("a,b");
  });
});

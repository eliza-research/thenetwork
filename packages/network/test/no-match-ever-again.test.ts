import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("classify no-match ever again", () => {
  test("the ever-again tail leaves the same target as again", () => {
    expect(classify("don't match me with him again")).toMatchObject({ kind: "block", target: "him" });
    expect(classify("don't match me with him ever again")).toMatchObject({ kind: "block", target: "him" });
    expect(classify("never match me with her ever again")).toMatchObject({ kind: "block", target: "her" });
    expect(classify("stop matching me with them ever again")).toMatchObject({ kind: "block", target: "them" });
  });

  test("a generic target is still not a block, ever or not", () => {
    expect(classify("don't match me with anyone ever again").kind).not.toBe("block");
    expect(classify("don't match me with anyone again").kind).not.toBe("block");
  });
});

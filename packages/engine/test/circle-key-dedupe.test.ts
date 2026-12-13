import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";
describe("circleKey deduplication", () => {
  test("duplicate and padded members key the same circle once", () => {
    expect(circleKey(["b", "a", "a", " b "] as never)).toBe("a,b");
    expect(circleKey(["a", "b"] as never)).toBe("a,b");
  });
});

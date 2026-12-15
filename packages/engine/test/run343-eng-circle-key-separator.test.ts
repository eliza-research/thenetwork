import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";

describe("eng-circle-key-separator", () => {
  test("eng-circle-key-separator", () => {
    expect(circleKey(["a,b", "c"])).not.toBe(circleKey(["a", "b,c"]));
    expect(circleKey(["b", "a", "a"])).toBe(circleKey(["a", "b"]));
    expect(circleKey(["a", "b"])).toBe("a,b");
  });
});

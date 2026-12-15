import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";

describe("eng-circle-key-duplicate-member", () => {
  test("eng-circle-key-duplicate-member", () => {
    expect(circleKey(["b", "a", "a"] as never)).toBe(circleKey(["a", "b"] as never));
    expect(circleKey(["a", "c"] as never)).not.toBe(circleKey(["a", "b"] as never));
  });
});

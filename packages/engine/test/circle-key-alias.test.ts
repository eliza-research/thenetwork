import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";

describe("circleKey", () => {
  test("different member sets never alias", () => {
    expect(circleKey(["a,b", "c"] as never)).not.toBe(circleKey(["a", "b,c"] as never));
  });
  test("order and duplicates do not change the key", () => {
    expect(circleKey(["b", "a", "a"] as never)).toBe(circleKey(["a", "b"] as never));
  });
});

import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";

describe("circle-key-separator-collision", () => {
  test("circle-key-separator-collision", () => {
    expect(circleKey(["a,b", "c"])).not.toBe(circleKey(["a", "b,c"]));
    expect(circleKey(["b", "a"])).toBe(circleKey(["a", "b"]));
  });
});

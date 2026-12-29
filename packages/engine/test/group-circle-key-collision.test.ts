import { describe, expect, test } from "vitest";
import { circleKey } from "../src/group.ts";

describe("circleKey", () => {
  test("member ids containing commas do not collide with a different circle", () => {
    expect(circleKey(["a,b", "c"])).not.toBe(circleKey(["a", "b,c"]));
  });
  test("the key is still order-insensitive", () => {
    expect(circleKey(["c", "a"])).toBe(circleKey(["a", "c"]));
  });
});

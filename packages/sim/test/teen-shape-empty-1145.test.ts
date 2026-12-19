import { describe, expect, test } from "vitest";
import { teenShape } from "../src/teen.ts";

describe("teenShape", () => {
  const shape = { category: "social", generator: "friend_circle", format: "small_group" };

  test("no participants cannot satisfy the teen shape", () => {
    expect(teenShape("friendship", [], { ...shape, roles: {} })).toEqual({ lane: true, laneOk: false });
  });

  test("a participant in a teen role still satisfies it", () => {
    expect(teenShape("friendship", ["a"], { ...shape, roles: { a: "peer" } })).toEqual({ lane: true, laneOk: true });
    expect(teenShape("friendship", ["a"], { ...shape, roles: { a: "host" } }).laneOk).toBe(false);
  });
});

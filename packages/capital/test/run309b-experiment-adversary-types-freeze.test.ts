import { describe, expect, test } from "vitest";
import { ADVERSARY } from "../experiments/world.ts";

describe("capital experiment adversary types", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ADVERSARY)).toBe(true);
  });
});

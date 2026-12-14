import { describe, expect, test } from "vitest";
import { BOAT_TYPES } from "../machine.ts";

describe("remote boat types", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BOAT_TYPES)).toBe(true);
  });
});

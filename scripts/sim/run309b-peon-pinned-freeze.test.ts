import { describe, expect, test } from "vitest";
import { PEON_PINNED } from "./peon.ts";

describe("pinned peon sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PEON_PINNED)).toBe(true);
    expect(Object.isFrozen(PEON_PINNED.seeds)).toBe(true);
  });
});

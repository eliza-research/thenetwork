import { describe, expect, test } from "vitest";
import { LADDER_FULL, LADDER_QUICK } from "./scale.ts";

describe("scale sim ladders", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LADDER_QUICK)).toBe(true);
    expect(Object.isFrozen(LADDER_FULL)).toBe(true);
  });
});

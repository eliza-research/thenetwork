import { describe, expect, test } from "vitest";
import { CLEF_PINNED } from "./clef.ts";

describe("pinned clef sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CLEF_PINNED)).toBe(true);
  });
});

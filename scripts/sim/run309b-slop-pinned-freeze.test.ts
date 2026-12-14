import { describe, expect, test } from "vitest";
import { SLOP_PINNED } from "./slop.ts";

describe("pinned slop sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SLOP_PINNED)).toBe(true);
    expect(Object.isFrozen(SLOP_PINNED.seeds)).toBe(true);
  });
});

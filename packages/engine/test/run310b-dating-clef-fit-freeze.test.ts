import { describe, expect, test } from "vitest";
import { DIMS, L2_GRID } from "../src/packs/dating/clef-fit/fit.ts";

describe("dating Clef fit dims and L2 grid", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DIMS)).toBe(true);
    expect(Object.isFrozen(L2_GRID)).toBe(true);
  });
});

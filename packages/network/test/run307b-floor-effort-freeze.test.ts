import { describe, expect, test } from "vitest";
import { FLOOR_EFFORT } from "../src/capital.ts";

describe("floor effort", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FLOOR_EFFORT)).toBe(true);
  });
});

import { describe, expect, test } from "vitest";
import { MISSIONS, POINTS } from "../src/scoring.ts";

describe("scoring points/missions", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(POINTS)).toBe(true);
    expect(Object.isFrozen(MISSIONS)).toBe(true);
  });
});

import { describe, expect, test } from "vitest";
import { BOUNDARIES } from "../src/taxonomy.ts";

describe("sim-taxonomy-boundaries-frozen", () => {
  test("sim-taxonomy-boundaries-frozen", () => {
    expect(Object.isFrozen(BOUNDARIES)).toBe(true);
    expect(BOUNDARIES).toContain("no loud venues");
  });
});

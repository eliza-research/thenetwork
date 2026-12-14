import { describe, expect, test } from "vitest";
import { FLOOR_EFFORT } from "../src/capital.ts";

describe("network floor effort freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FLOOR_EFFORT)).toBe(true);
    expect(() => (FLOOR_EFFORT as { planBuildingOptions: number }).planBuildingOptions = 99).toThrow();
    expect(FLOOR_EFFORT.conciergeResearchDepth).toBe(3);
  });
});

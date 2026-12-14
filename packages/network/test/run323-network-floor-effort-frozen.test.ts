import { describe, expect, test } from "vitest";
import { FLOOR_EFFORT } from "../src/capital.ts";

describe("network-floor-effort-frozen", () => {
  test("network-floor-effort-frozen", () => {
    expect(() => { (FLOOR_EFFORT as { conciergeResearchDepth: number }).conciergeResearchDepth = 99; }).toThrow(); expect(FLOOR_EFFORT.conciergeResearchDepth).toBe(3);
    expect(FLOOR_EFFORT.planBuildingOptions).toBe(3);
  });
});

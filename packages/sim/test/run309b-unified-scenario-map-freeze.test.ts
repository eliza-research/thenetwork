import { describe, expect, test } from "vitest";
import { UNIFIED_SCENARIO_MAP } from "../src/scenarios/unified.ts";

describe("unified scenario map", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(UNIFIED_SCENARIO_MAP)).toBe(true);
  });
});

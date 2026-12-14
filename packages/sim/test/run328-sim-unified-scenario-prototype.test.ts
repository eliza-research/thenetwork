import { describe, expect, test } from "vitest";
import { getUnifiedScenario, UNIFIED_SCENARIOS } from "../src/scenarios/unified.ts";

describe("sim-unified-scenario-prototype", () => {
  test("sim-unified-scenario-prototype", () => {
    expect(() => getUnifiedScenario("toString" as never)).toThrow(/unknown unified scenario/); expect(() => getUnifiedScenario("constructor" as never)).toThrow(/unknown unified scenario/);
    expect(getUnifiedScenario(UNIFIED_SCENARIOS[0]!.id).id).toBe(UNIFIED_SCENARIOS[0]!.id);
  });
});

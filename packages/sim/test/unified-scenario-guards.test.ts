import { describe, expect, it } from "vitest";
import type { City } from "@thenetwork/core";
import {
  createSingleUserLaunchScenario,
  getUnifiedScenario,
  type UnifiedScenarioId,
} from "../src/scenarios/unified.ts";

describe("unified scenario preset hardening", () => {
  it("rejects unknown and Object.prototype keys in getUnifiedScenario", () => {
    expect(() => getUnifiedScenario("toString" as UnifiedScenarioId)).toThrow(RangeError);
    expect(() => getUnifiedScenario("constructor" as UnifiedScenarioId)).toThrow(RangeError);
    expect(() => getUnifiedScenario("nonexistent" as UnifiedScenarioId)).toThrow(RangeError);
  });

  it("returns isolated clones from getUnifiedScenario so caller mutations do not pollute later runs", () => {
    const first = getUnifiedScenario("platform_crackdown");
    (first.cities as City[]).push("miami");
    first.winTarget.minCrackdownRecoveryShare = 0;
    const second = getUnifiedScenario("platform_crackdown");
    expect(second.cities).toEqual(["nyc", "sf"]);
    expect(second.winTarget.minCrackdownRecoveryShare).toBe(0.6);
  });

  it("validates city in createSingleUserLaunchScenario", () => {
    expect(createSingleUserLaunchScenario("sf").cities).toEqual(["sf"]);
    expect(() => createSingleUserLaunchScenario("mars" as City)).toThrow(RangeError);
    expect(() => createSingleUserLaunchScenario("" as City)).toThrow(RangeError);
  });
});

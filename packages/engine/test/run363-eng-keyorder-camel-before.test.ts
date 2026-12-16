import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-keyorder-camel-before", () => {
  test("eng-keyorder-camel-before", () => {
    expect(keyOrderOk({ steelmanFor: "for", verdict: "yes" }, ["steelman_for"], "verdict")).toBe(true);
    expect(keyOrderOk({ verdict: "yes", steelmanFor: "for" }, ["steelman_for"], "verdict")).toBe(false);
    expect(keyOrderOk({ steelmanFor: "for", verdict: "yes", steelman_for: "late" }, ["steelman_for"], "verdict")).toBe(true);
    expect(keyOrderOk({ verdict: "yes", steelmanFor: "for", steelman_for: "late" }, ["steelman_for"], "verdict")).toBe(false);
    expect(keyOrderOk({ steelman_for: "for", verdictFinal: "yes" }, ["steelman_for"], "verdict_final")).toBe(true);
    expect(keyOrderOk({ steelman_for: "for", verdict: "yes" }, ["steelmanFor"], "verdict")).toBe(true);
  });
});

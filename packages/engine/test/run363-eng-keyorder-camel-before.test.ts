import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-keyorder-camel-before", () => {
  test("eng-keyorder-camel-before", () => {
    expect(keyOrderOk({ steelmanFor: "for", verdict: "yes" }, ["steelman_for"], "verdict")).toBe(true);
    expect(keyOrderOk({ verdict: "yes", steelmanFor: "for" }, ["steelman_for"], "verdict")).toBe(false);
  });
});

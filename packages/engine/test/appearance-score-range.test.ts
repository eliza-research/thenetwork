import { describe, expect, test } from "vitest";
import { appearanceFacet, parseAppearance } from "../src/packs/dating/appearance.ts";

describe("appearance score ranges", () => {
  test("parseAppearance clamps stored z-scores and confidences to their documented ranges", () => {
    expect(parseAppearance([
      "appearance:face=99",
      "appearance:body=-99",
      "appearance:overall=4.5",
      "appearance:conf=7",
      "appearance:bodyType=athletic",
      "appearance:bodyTypeConf=-2",
    ])).toEqual({
      face: 3,
      body: -3,
      overall: 3,
      confidence: 1,
      bodyType: "athletic",
      bodyTypeConfidence: 0,
    });
  });

  test("parseAppearance does not read an empty value as a neutral zero score", () => {
    expect(parseAppearance([
      "appearance:face=",
      "appearance:body=0.50",
      "appearance:overall=0.50",
      "appearance:conf=0.90",
    ])).toBeUndefined();
  });

  test("appearanceFacet writes only in-range tags and facet confidence", () => {
    const facet = appearanceFacet(
      "cand1",
      { age: 29, ageVerified: true },
      { face: 99, body: -99, overall: Number.NaN, confidence: 7, bodyType: "athletic", bodyTypeConfidence: -2, model: "test" },
      1_700_000_000_000,
    );
    expect(facet.confidence).toBe(1);
    expect(parseAppearance(facet.tags)).toEqual({
      face: 3,
      body: -3,
      overall: 0,
      confidence: 1,
      bodyType: "athletic",
      bodyTypeConfidence: 0,
    });
  });
});

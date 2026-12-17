import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-behance-dribbble", () => {
  test("sim-judge-handle-behance-dribbble", () => {
    expect(findContactDetails("behance: maya.climbs")).toEqual(["behance: maya.climbs"]); expect(findContactDetails("dribbble: maya.climbs")).toEqual(["dribbble: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

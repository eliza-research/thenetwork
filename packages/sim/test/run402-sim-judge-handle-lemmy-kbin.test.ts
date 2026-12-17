import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-lemmy-kbin", () => {
  test("sim-judge-handle-lemmy-kbin", () => {
    expect(findContactDetails("lemmy: maya.climbs")).toEqual(["lemmy: maya.climbs"]); expect(findContactDetails("kbin: maya.climbs")).toEqual(["kbin: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

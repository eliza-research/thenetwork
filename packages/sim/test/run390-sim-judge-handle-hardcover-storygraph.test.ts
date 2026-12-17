import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-hardcover-storygraph", () => {
  test("sim-judge-handle-hardcover-storygraph", () => {
    expect(findContactDetails("hardcover: maya.climbs")).toEqual(["hardcover: maya.climbs"]); expect(findContactDetails("storygraph: maya.climbs")).toEqual(["storygraph: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

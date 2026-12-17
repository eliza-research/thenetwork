import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-pixelfed-friendica", () => {
  test("sim-judge-handle-pixelfed-friendica", () => {
    expect(findContactDetails("pixelfed: maya.climbs")).toEqual(["pixelfed: maya.climbs"]); expect(findContactDetails("friendica: maya.climbs")).toEqual(["friendica: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

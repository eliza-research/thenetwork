import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-soundcloud-bandcamp", () => {
  test("sim-judge-handle-soundcloud-bandcamp", () => {
    expect(findContactDetails("soundcloud: maya.climbs")).toEqual(["soundcloud: maya.climbs"]); expect(findContactDetails("bandcamp: maya.climbs")).toEqual(["bandcamp: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

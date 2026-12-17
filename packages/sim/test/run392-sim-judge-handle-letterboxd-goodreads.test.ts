import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-letterboxd-goodreads", () => {
  test("sim-judge-handle-letterboxd-goodreads", () => {
    expect(findContactDetails("letterboxd: maya.climbs")).toEqual(["letterboxd: maya.climbs"]); expect(findContactDetails("goodreads: maya.climbs")).toEqual(["goodreads: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});

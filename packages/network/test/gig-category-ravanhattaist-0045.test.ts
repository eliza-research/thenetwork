import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ravanhattaist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a ravanhattaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ravanhattaists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two ravanhattaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two ravanhattaists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for ravanhattaists", () => {
  expect(parseGigPosting("not two ravanhattaists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three ravanhattaists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two ravanhattaists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

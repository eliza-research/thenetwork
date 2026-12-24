import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a parmupillist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a parmupillist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 parmupillists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two parmupillists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two parmupillists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for parmupillists", () => {
  expect(parseGigPosting("not two parmupillists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three parmupillists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two parmupillists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chopochoorist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a chopochoorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chopochoorists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two chopochoorists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two chopochoorists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for chopochoorists", () => {
  expect(parseGigPosting("not two chopochoorists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three chopochoorists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two chopochoorists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

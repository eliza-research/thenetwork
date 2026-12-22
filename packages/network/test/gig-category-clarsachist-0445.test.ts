import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a clarsachist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a clarsachist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 clarsachists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two clarsachists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two clarsachists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for clarsachists", () => {
  expect(parseGigPosting("not two clarsachists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three clarsachists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two clarsachists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

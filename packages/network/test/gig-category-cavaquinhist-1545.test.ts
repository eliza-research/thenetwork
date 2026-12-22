import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cavaquinhist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a cavaquinhist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cavaquinhists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two cavaquinhists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two cavaquinhists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for cavaquinhists", () => {
  expect(parseGigPosting("not two cavaquinhists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three cavaquinhists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two cavaquinhists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

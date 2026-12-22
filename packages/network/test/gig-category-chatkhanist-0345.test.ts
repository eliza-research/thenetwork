import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chatkhanist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a chatkhanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chatkhanists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two chatkhanists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two chatkhanists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for chatkhanists", () => {
  expect(parseGigPosting("not two chatkhanists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three chatkhanists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two chatkhanists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

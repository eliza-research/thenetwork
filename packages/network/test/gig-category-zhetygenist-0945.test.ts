import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a zhetygenist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a zhetygenist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 zhetygenists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two zhetygenists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two zhetygenists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for zhetygenists", () => {
  expect(parseGigPosting("not two zhetygenists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three zhetygenists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two zhetygenists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

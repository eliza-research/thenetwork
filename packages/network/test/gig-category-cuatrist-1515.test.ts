import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cuatrist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a cuatrist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cuatrists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two cuatrists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two cuatrists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for cuatrists", () => {
  expect(parseGigPosting("not two cuatrists, need three florists")).toMatchObject({ slots: 3, category: "creative" });
  expect(parseGigPosting("need a florist to help three cuatrists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two cuatrists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});

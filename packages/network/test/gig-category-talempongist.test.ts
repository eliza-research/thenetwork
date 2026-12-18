import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a talempongist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a talempongist in Brooklyn, $50/hr"))
    .toMatchObject({ title: "talempongist", category: "creative", rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated talempongist count reads as slots", () => {
  expect(isGigCommand("need two talempongists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 talempongists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two talempongists in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a talempongist in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("refused, audience, and question talempongist mentions are not worker counts", () => {
  expect(parseGigPosting("not two talempongists, need three tutors"))
    .toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three talempongists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two talempongists?")).toBe(false);
});

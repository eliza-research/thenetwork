import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an algozaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an algozaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 algozaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two algozaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted algozaists start a gig, refused algozaists do not supply category or count", () => {
  expect(isGigCommand("need 2 algozaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an algozaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no algozaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two algozaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two algozaists?")).toBe(false);
});

test("an algozaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three algozaists").slots).toBeUndefined();
  expect(parseGigPosting("need an algozaist to serve 12 people").slots).toBeUndefined();
});

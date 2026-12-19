import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a begenaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a begenaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 begenaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two begenaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted begenaists start a gig, refused begenaists do not supply category or count", () => {
  expect(isGigCommand("need 2 begenaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a begenaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no begenaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two begenaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two begenaists?")).toBe(false);
});

test("a begenaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three begenaists").slots).toBeUndefined();
  expect(parseGigPosting("need a begenaist to serve 12 people").slots).toBeUndefined();
});

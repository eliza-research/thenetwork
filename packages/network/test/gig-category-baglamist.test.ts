import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a baglamist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a baglamist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 baglamists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two baglamists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted baglamists start a gig, refused baglamists do not supply category or count", () => {
  expect(isGigCommand("need 2 baglamists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a baglamist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no baglamists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two baglamists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two baglamists?")).toBe(false);
});

test("a baglamist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three baglamists").slots).toBeUndefined();
  expect(parseGigPosting("need a baglamist to serve 12 people").slots).toBeUndefined();
});

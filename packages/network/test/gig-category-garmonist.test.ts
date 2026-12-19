import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a garmonist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a garmonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 garmonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two garmonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted garmonists start a gig, refused garmonists do not supply category or count", () => {
  expect(isGigCommand("need 2 garmonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a garmonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no garmonists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two garmonists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two garmonists?")).toBe(false);
});

test("a garmonist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three garmonists").slots).toBeUndefined();
  expect(parseGigPosting("need a garmonist to serve 12 people").slots).toBeUndefined();
});

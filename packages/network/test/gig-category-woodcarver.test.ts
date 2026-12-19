import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a woodcarver gig reads as creative like other craft/performer gigs", () => {
  expect(parseGigPosting("post a gig: need a woodcarver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 woodcarvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two woodcarvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted woodcarvers start a gig, refused woodcarvers do not supply category or count", () => {
  expect(isGigCommand("need 2 woodcarvers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a woodcarver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no woodcarvers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two woodcarvers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two woodcarvers?")).toBe(false);
});

test("a woodcarver audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three woodcarvers").slots).toBeUndefined();
  expect(parseGigPosting("need a woodcarver to serve 12 people").slots).toBeUndefined();
});

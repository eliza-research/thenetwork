import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dholist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a dholist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dholists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two dholists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted dholists start a gig, refused dholists do not supply category or count", () => {
  expect(isGigCommand("need 2 dholists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a dholist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no dholists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two dholists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two dholists?")).toBe(false);
});

test("a dholist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three dholists").slots).toBeUndefined();
  expect(parseGigPosting("need a dholist to serve 12 people").slots).toBeUndefined();
});

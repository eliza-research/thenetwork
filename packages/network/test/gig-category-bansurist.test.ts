import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bansurist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a bansurist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bansurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bansurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted bansurists start a gig, refused bansurists do not supply category or count", () => {
  expect(isGigCommand("need 2 bansurists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bansurist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bansurists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two bansurists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two bansurists?")).toBe(false);
});

test("a bansurist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three bansurists").slots).toBeUndefined();
  expect(parseGigPosting("need a bansurist to serve 12 people").slots).toBeUndefined();
});

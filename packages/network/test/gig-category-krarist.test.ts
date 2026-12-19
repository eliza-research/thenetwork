import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a krarist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a krarist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 krarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two krarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted krarists start a gig, refused krarists do not supply category or count", () => {
  expect(isGigCommand("need 2 krarists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a krarist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no krarists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two krarists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two krarists?")).toBe(false);
});

test("a krarist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three krarists").slots).toBeUndefined();
  expect(parseGigPosting("need a krarist to serve 12 people").slots).toBeUndefined();
});

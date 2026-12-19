import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a torbanist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a torbanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 torbanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two torbanists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted torbanists start a gig, refused torbanists do not supply category or count", () => {
  expect(isGigCommand("need 2 torbanists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a torbanist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no torbanists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two torbanists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two torbanists?")).toBe(false);
});

test("a torbanist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three torbanists").slots).toBeUndefined();
  expect(parseGigPosting("need a torbanist to serve 12 people").slots).toBeUndefined();
});

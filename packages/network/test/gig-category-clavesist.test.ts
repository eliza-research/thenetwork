import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a clavesist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a clavesist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 clavesists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two clavesists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted clavesists start a gig, refused clavesists do not supply category or count", () => {
  expect(isGigCommand("need 2 clavesists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a clavesist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no clavesists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two clavesists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two clavesists?")).toBe(false);
});

test("a clavesist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three clavesists").slots).toBeUndefined();
  expect(parseGigPosting("need a clavesist to serve 12 people").slots).toBeUndefined();
});

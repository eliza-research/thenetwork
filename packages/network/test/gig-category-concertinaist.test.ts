import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a concertinaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a concertinaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 concertinaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two concertinaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted concertinaists start a gig, refused concertinaists do not supply category or count", () => {
  expect(isGigCommand("need 2 concertinaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a concertinaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no concertinaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two concertinaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two concertinaists?")).toBe(false);
});

test("a concertinaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three concertinaists").slots).toBeUndefined();
  expect(parseGigPosting("need a concertinaist to serve 12 people").slots).toBeUndefined();
});

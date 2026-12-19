import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a yatgaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a yatgaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 yatgaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two yatgaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted yatgaists start a gig, refused yatgaists do not supply category or count", () => {
  expect(isGigCommand("need 2 yatgaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a yatgaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no yatgaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two yatgaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two yatgaists?")).toBe(false);
});

test("a yatgaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three yatgaists").slots).toBeUndefined();
  expect(parseGigPosting("need a yatgaist to serve 12 people").slots).toBeUndefined();
});

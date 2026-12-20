import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dental hygienist gig reads as creative like a barber gig", () => {
  expect(parseGigPosting("post a gig: need a dental hygienist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dental hygienists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two dental hygienists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a barber in Brooklyn, $50/hr").category).toBe("creative");
});

test("the hyphenated dental-hygienist form classifies and counts too", () => {
  expect(parseGigPosting("post a gig: need a dental-hygienist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dental-hygienists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two dental-hygienists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dental hygienist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dental hygienists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dental hygienists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dental hygienistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two dental hygienists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dental hygienist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a hairdresser in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("oral hygienist(s) classify and count", () => {
  expect(parseGigPosting("post a gig: need an oral hygienist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 oral hygienists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

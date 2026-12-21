import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a woodturner gig reads as creative", () => {
  expect(parseGigPosting("post a gig: need a woodturner in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 woodturners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two woodturners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a woodturner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three woodturners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no woodturners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a woodturnerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two woodturners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a woodturner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("woodturner is creative, not labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need a woodturner in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 woodturners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cimbalomist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cimbalomist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted, started, and refused cimbalomist requests", () => {
  expect(parseGigPosting("post a gig: need 2 cimbalomists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cimbalomists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a cimbalomist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cimbalomists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cimbalomist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a cimbalomist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cimbalomists needed").category).toBeUndefined();
});

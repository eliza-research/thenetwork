import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beadworker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a beadworker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 beadworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two beadworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need beadworking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need beadwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a beadworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three beadworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no beadworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a beadworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need beadworkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bead in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two beadworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a beadworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

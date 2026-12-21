import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wax carver gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a wax carver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 wax carvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two wax carvers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need wax carving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wax carver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wax carvers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wax carvers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wax carverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wax in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two wax carvers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wax carver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("declining wax carving does not assign the creative category (reviewer)", () => {
  const text = "post a gig: need a studio helper in Brooklyn, $50/hr, no wax carving required";
  expect(isGigCommand(text)).toBe(true);
  expect(parseGigPosting(text).category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wax carving in Brooklyn, $50/hr").category).toBe("creative");
});

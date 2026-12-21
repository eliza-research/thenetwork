import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a scrimshander gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a scrimshander in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 scrimshanders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two scrimshanders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need scrimshaw in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need scrimshawing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need scrimshawed bone in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need scrimshaws in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a scrimshander")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three scrimshanders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no scrimshanders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a scrimshanderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a scrim in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two scrimshanders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a scrimshander?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

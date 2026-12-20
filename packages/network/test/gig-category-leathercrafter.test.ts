import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a leathercrafter gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a leathercrafter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 leathercrafters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two leathercrafters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a leathercrafter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three leathercrafters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no leathercrafters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a leathercrafterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two leathercrafters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a leathercrafter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a role marked not required does not set the category", () => {
  expect(parseGigPosting("post a gig: need someone to fix a zipper in Brooklyn, leathercrafter not required, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, leathercrafter not needed, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 leathercrafters in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a typographer gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a typographer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 typographers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two typographers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need typography in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a typographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three typographers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no typographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no typography needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dont need typography").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no need for typography").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a typographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need typographyx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two typographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a typographer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

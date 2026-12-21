import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a contortionist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a contortionist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 contortionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two contortionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need contortion in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need contortionism in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a contortionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three contortionists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no contortionists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no contortion needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no contortionism needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not contortion")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a contortionistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need contortionx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need contortionismx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need to contort in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a contortionist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two contortionists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a contortionist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

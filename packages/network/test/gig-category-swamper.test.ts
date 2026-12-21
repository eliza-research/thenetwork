import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a swamper gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a swamper in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 swampers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two swampers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need swamping help in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a swamper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not swamping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three swampers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no swampers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no swamping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a swamperx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need swampingx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two swampers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a swamper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

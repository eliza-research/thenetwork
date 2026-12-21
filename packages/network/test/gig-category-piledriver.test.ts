import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a piledriver gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a piledriver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a pile-driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 piledrivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two pile drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need piledriving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need pile-driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need pile driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a piledriver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three piledrivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no piledrivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pile driving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pile-driving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no piledriving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no pile driving needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a piledriverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need piledrivingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two piledrivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a piledriver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

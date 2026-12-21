import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a muleteer gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a muleteer in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 muleteers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two muleteers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mule-teer in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need muleteering in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a muleteer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three muleteers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no muleteers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a muleteerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need muleteeringx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two muleteers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a muleteer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

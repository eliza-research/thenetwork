import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a drayman gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a drayman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 draymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two draymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need drayage in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a drayman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three draymen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no draymen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a draymanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two draymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a drayman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("draywoman/draywomen forms are labor_moving with slots (review)", () => {
  expect(parseGigPosting("post a gig: need a draywoman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 draywomen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a farmworker gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a farmworker in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 farmworkers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two farmworkers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a farm-worker in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need farmwork in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need farm-work in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a farmworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three farmworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no farmworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a farmworkerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need farmworkx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two farmworkers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a farmworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

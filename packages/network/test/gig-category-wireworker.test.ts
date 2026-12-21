import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wireworker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a wireworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wireworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wireworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wireworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wireworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wireworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wireworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two wireworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wireworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced wire worker + wireworking activity is labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need 2 wire workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a wire-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wireworking in Brooklyn, $50/hr").category).toBe("labor_moving");
});

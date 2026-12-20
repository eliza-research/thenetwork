import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a quarry worker gig reads as labor_moving like a mason gig", () => {
  expect(parseGigPosting("post a gig: need a quarry worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 quarry workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two quarry workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mason in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("quarry operator and hyphenated forms classify and count", () => {
  expect(parseGigPosting("post a gig: need a quarry operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 quarry operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a quarry-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need two quarry-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 quarry-operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a quarry worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three quarry workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no quarry workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a quarry workerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a quarry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two quarry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a quarry worker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("quarryman/quarrymen classify and count", () => {
  expect(parseGigPosting("post a gig: need a quarryman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 quarrymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two quarrymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

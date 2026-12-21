import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a freight handler gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a freight handler in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a freight-handler in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 freight handlers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two freight-handlers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need freight handling in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need freight-handling in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a freight handler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three freight handlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no freight handlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a freight handlerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need freight handlingx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two freight handlers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a freight handler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

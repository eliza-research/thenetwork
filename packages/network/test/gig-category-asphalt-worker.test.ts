import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an asphalt worker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need an asphalt worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 asphalt workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two asphalt workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need asphalting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need asphalt paving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an asphalt-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need asphalt-paving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an asphalt worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three asphalt workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no asphalt workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 asphalt-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: no asphalt-workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need asphalt in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an asphalt workerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need asphaltingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two asphalt workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an asphalt worker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

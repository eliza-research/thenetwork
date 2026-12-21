import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cargo handler gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a cargo handler in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 cargo handlers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two cargo handlers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a cargo-handler in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need cargo handling in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need cargo-handling in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cargo handler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cargo handlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cargo handlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cargo handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cargo-handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cargo handling, just tutoring").category).toBe("tutoring");
  expect(isGigCommand("need a cargo handler in Brooklyn, $25/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a cargo handlerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need cargo handlingx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two cargo handlers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a cargo handler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

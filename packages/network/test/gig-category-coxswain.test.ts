import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coxswain gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a coxswain in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coxswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two coxswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need coxswaining in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coxswain")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coxswains").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coxswains needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coxswaining needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coxswaining not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: don't need coxswaining").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coxswain not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coxswaining, need tutoring, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need tutoring, no coxswaining, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 head coxswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two rowing coxswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("need 2 head coxswains in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a coxswainx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need coxswainingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two coxswains in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coxswain?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

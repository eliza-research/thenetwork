import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ironfounder gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need an ironfounder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ironfounders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ironfounders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need ironfounding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an ironfounder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ironfounders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ironfounders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ironfounderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ironfound in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two ironfounders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an ironfounder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("open/hyphenated iron founder forms are labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need an iron founder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 iron-founders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need iron-founding in Brooklyn, $50/hr").category).toBe("labor_moving");
});

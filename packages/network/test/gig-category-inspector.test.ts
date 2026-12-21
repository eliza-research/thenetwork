import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an inspector gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a home inspector in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 home inspectors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two home inspectors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a home inspector")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three inspectors").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no inspectors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an inspectorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two home inspectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an inspector?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("home inspection activity is labor_moving; bare inspector is not (review)", () => {
  expect(parseGigPosting("post a gig: need a home inspection in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an inspector in Brooklyn, $50/hr").category).toBeUndefined();
});

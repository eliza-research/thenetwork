import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shepherdess gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a shepherdess in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shepherdesses in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 shepherdesses in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two shepherdesses in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need shepherding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shepherdess work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shepherdess working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shepherdess-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shepherdess_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shepherdess")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three shepherdesses").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no shepherdesses needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shepherding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shepherdess work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not shepherding")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not shepherdess-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a shepherdessx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need shepherdingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a shepherdess in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two shepherdesses in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shepherdess?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

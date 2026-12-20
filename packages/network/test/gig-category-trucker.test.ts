import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trucker gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a trucker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 truckers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two truckers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a trucker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three truckers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no truckers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a truckerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two truckers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a trucker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

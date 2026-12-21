import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a prep cook gig reads as event_staff like a caterer gig", () => {
  expect(parseGigPosting("post a gig: need a prep cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 prep cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two prep cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need food prep in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need food preparation in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a prep cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three prep cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no prep cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a prep cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need prep in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two prep cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a prep cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

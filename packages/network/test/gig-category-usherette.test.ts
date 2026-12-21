import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an usherette gig reads as event_staff like an usher gig", () => {
  expect(parseGigPosting("post a gig: need an usherette in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 usherettes in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two usherettes in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need ushering in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an usherette")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three usherettes").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no usherettes needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ushering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ushering")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an usherettex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need usheringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an usherette in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two usherettes in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an usherette?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

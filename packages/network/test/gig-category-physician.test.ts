import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a physician gig reads as event_staff like a security guard gig", () => {
  expect(parseGigPosting("post a gig: need a physician in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 physicians in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two physicians in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a physician")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three physicians").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no physicians needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a physicianx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two physicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a physician?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("doctor synonym reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a doctor in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 doctors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

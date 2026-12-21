import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sandwich maker gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a sandwich maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sandwich-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sandwich makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two sandwich-makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need sandwich-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need sandwich making in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sandwich maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sandwich makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sandwich makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sandwich-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not sandwich-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need sandwich-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sandwich in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a sandwich maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a sandwich-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sandwich makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sandwich maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a breakfast cook gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a breakfast cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a breakfast-cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 breakfast cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two breakfast-cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 breakfast  cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need breakfast-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need breakfast cooking in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a breakfast cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three breakfast cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no breakfast cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no breakfast-cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not breakfast-cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need breakfast-cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a breakfast in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a breakfast cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a breakfast-cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two breakfast cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a breakfast cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

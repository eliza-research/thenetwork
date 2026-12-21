import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a banquet cook gig reads as event_staff like a waiter gig", () => {
  expect(parseGigPosting("post a gig: need a banquet cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 banquet cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two banquet cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need banquet cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a banquet cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three banquet cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no banquet cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a banquet cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need banquet cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a banquet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two banquet cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a banquet cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

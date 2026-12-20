import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a brewmaster gig reads as event_staff like a sommelier or bartender gig", () => {
  expect(parseGigPosting("post a gig: need a brewmaster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 brewmasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two brewmasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a brewmaster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three brewmasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no brewmasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a brewmasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two brewmasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a brewmaster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an event planner gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need an event planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an event-planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 event planners in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two event-planners in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need event planning in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need event-planning in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an event planner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three event planners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no event planners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no event planning needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not event-planning")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an event plannerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need event planningx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a planner in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an event planner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two event planners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an event planner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stage manager gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a stage manager in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a stage-manager in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 stage managers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two stage-managers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 stage  managers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need stage-managing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need stage managing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need stage-management in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stage manager")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stage managers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stage managers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stage-managing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stage-managing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need stage-managingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stage in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a manager in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stage manager in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stage-manager in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stage managers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stage manager?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

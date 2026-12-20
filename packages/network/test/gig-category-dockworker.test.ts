import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dockworker gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a dockworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dockworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dockworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dockworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dockworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dockworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dockworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two dockworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dockworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced and hyphenated dock worker spellings also read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a dock worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dock-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

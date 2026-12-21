import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ditchdigger gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a ditchdigger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ditchdiggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ditch diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need ditch digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ditch-digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditch-digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need two ditch-diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ditchdigger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ditchdiggers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditchdiggers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ditchdiggerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need digging in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a receptionist in Brooklyn; no ditch digging required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a receptionist in Brooklyn; ditch digging not required").category).toBeUndefined();
  expect(isGigCommand("need two ditchdiggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ditchdigger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

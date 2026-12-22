import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a harbormaster gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a harbormaster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 harbormasters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two harbormasters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a harbourmaster in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a harbor-master in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a harbor_master in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a harbor master in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbormaster work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbor-master-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need harbor_master_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a harbormaster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three harbormasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no harbormasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no harbormaster work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not harbormaster work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not harbor-master-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a harbormasterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a harbor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a master in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a harbormaster in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a harbor-master in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two harbormasters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a harbormaster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

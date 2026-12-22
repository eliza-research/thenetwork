import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a groundworker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a groundworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need groundworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ground-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ground-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ground worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ground workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 groundworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ground-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a groundworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring groundworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 groundworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two groundworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for groundworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need groundwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ground-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need groundworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ground-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a groundworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three groundworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no groundworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no groundwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ground-working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not groundwork")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: groundworkers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a groundworker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a ground-worker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundwork is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ground-working isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworking is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a groundworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need groundworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ground in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a groundworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need groundworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for ground-workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a groundworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring groundworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 groundworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two groundworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two groundworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a groundworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("never groundworker refusals are stripped", () => {
  expect(parseGigPosting("post a gig: groundworkers are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundwork is never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: groundworkers won't ever be required").category).toBeUndefined();
});

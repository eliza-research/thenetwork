import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dredger gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a dredger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dredgers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dredgers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dredgers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need dredging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dredger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dredgers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dredgers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dredging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dredging is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dredgers are not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not dredging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a dredgerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need dredgingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dredge in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dredger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two dredgers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dredger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

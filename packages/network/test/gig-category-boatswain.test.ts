import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a boatswain gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a boatswain in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 boatswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two boatswains in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a bosun in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 bosuns in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need boatswain work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need boatswain-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need boatswain working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need boatswainwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need boatswain_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need bosun work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need bosun-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a boatswain")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three boatswains").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no boatswains needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no boatswain work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not boatswain work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not boatswain-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bosunwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not boatswain_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a boatswainx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bosunx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a boat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a boatswain in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bosun in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two boatswains in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a boatswain?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

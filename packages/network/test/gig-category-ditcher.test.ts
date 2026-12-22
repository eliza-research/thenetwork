import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ditcher gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a ditcher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ditchers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ditchers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need ditcher work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditcher-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditcher_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ditcher")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ditchers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditchers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditcher work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ditcher work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ditcher-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a ditcherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ditch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ditcher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ditchers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ditcher?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

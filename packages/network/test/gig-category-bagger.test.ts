import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bagger gig reads as labor_moving like a cleaner or janitor gig", () => {
  expect(parseGigPosting("post a gig: need a bagger in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 baggers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two baggers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a janitor in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bagger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three baggers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no baggers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a baggerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need baggage help in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two baggers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a bagger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

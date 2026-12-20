import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coffee roaster gig reads as event_staff like a bartender or sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a coffee roaster in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 coffee roasters in Brooklyn, $25/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two coffee roasters in Brooklyn, $25/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $25/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coffee roaster")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coffee roasters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coffee roasters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coffee roasterx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a roaster in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two coffee roasters in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a coffee roaster?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

test("hyphenated coffee-roaster reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a coffee-roaster in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 coffee-roasters in Brooklyn, $25/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

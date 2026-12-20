import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oyster shucker gig reads as event_staff like a bartender or sommelier gig", () => {
  expect(parseGigPosting("post a gig: need an oyster shucker in Brooklyn, $30/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 oyster shuckers in Brooklyn, $30/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two oyster shuckers in Brooklyn, $30/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $30/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $30/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an oyster shucker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three oyster shuckers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no oyster shuckers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an oyster shuckerx in Brooklyn, $30/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an oyster in Brooklyn, $30/hr").category).toBeUndefined();
  expect(isGigCommand("need two oyster shuckers in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("Need an oyster shucker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $30/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $30/hr").category).toBe("tutoring");
});

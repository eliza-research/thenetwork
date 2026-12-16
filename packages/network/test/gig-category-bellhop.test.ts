import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bellhop gig reads as event_staff like a hostess or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a bellhop in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bellhops in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bellhops in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("bellhop is a counted/start gig role, and refused bellhops do not set the category", () => {
  expect(isGigCommand("need a bellhop in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 3 bellhops in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bellhop")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bellhops needed").category).toBeUndefined();
});

test("a bellhop lookalike or a question does not read as a bellhop gig", () => {
  expect(parseGigPosting("post a gig: need a bellhopx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Need a bellhop?")).toBe(false);
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cellarer gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a cellarer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cellarers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two cellarers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cellarer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cellarers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cellarers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cellarerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two cellarers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cellarer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("cellarmaster spellings read as event_staff with slots", () => {
  expect(parseGigPosting("post a gig: need a cellarmaster in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cellarmasters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two cellar masters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

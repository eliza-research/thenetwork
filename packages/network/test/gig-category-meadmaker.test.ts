import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a meadmaker gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a meadmaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mead maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 meadmakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two meadmakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need meadmaking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need mead making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a meadmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three meadmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no meadmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a meadmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need meadmakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mead in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two meadmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a meadmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

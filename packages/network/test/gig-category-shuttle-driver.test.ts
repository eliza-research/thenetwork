import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shuttle driver gig reads as event_staff like a chauffeur gig", () => {
  expect(parseGigPosting("post a gig: need a shuttle driver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 shuttle drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two shuttle drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a shuttle-driver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need two shuttle-drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shuttle driver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three shuttle drivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no shuttle drivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shuttle driverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two shuttle drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shuttle driver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

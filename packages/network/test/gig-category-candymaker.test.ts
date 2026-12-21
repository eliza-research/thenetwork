import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a candymaker gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a candymaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a candy maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a candy-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 candymakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two candy makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need candymaking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need candy making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need candy-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a candymaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three candymakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no candymakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no candy making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not candymaking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a candymakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need candymakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need candy in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a candymaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two candy makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a candymaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

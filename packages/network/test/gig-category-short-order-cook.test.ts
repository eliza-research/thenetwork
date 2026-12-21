import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a short-order cook gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a short-order cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a short order cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 short-order cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two short order cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need short-order cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need short order cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a short-order cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three short-order cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no short-order cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no short-order cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not short order cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a short-order cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need short-order cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cook in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a short-order cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two short order cooks in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: short-order cooking isn't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: short order cook is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tutoring, short-order cooking isn't required, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: we need a short order  cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(isGigCommand("We need a short order  cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two short  order  cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a short-order cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

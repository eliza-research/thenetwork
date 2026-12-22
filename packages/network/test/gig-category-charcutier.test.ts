import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a charcutier gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a charcutier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need charcutiers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 charcutiers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two charcutiers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need charcuterie in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a charcutier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three charcutiers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no charcutiers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no charcuterie needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not charcuterie")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a charcutierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need charcuteriex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a charcutier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two charcutiers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a charcutier?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

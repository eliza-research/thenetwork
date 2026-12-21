import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sushi chef gig reads as event_staff like a caterer gig", () => {
  expect(parseGigPosting("post a gig: need a sushi chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sushi chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two sushi chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need sushi making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sushi chef")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sushi chefs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sushi chefs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sushi chefx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sushi in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two sushi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sushi chef?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hyphenated sushi-chef/sushi-making forms are event_staff (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a sushi-chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sushi-chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need sushi-making in Brooklyn, $50/hr").category).toBe("event_staff");
});

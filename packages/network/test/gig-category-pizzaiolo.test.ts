import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pizzaiolo gig reads as event_staff like a bartender or sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a pizzaiolo in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pizzaioli in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pizzaiolos in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pizzaiolo")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pizzaioli").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizzaioli needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pizzaiolox in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pizza in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two pizzaioli in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pizzaiolo?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

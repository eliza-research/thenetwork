import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cashier gig reads as event_staff like a check-in staff gig", () => {
  expect(parseGigPosting("post a gig: need a cashier in Brooklyn, $25/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cashiers in Brooklyn, $25/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two cashiers in Brooklyn, $25/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $25/hr").category).toBe("event_staff");
});

test("a refused cashier does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cashier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cashiers needed").category).toBeUndefined();
});

test("a cashier request starts a gig, a question or a cashier's check does not", () => {
  expect(isGigCommand("need a cashier in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a cashier?")).toBe(false);
  expect(parseGigPosting("post a gig: need a cashier's check in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cashierx in Brooklyn, $25/hr").category).toBeUndefined();
});

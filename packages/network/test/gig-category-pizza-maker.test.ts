import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pizza maker gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a pizza maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pizza-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pizzamaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pizza makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pizza-makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 pizza  makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pizza-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pizza making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pizzamaking in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pizza maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pizza makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizza makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizza-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pizza-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need pizza-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pizza in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pizza maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pizzamaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pizza makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pizza maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

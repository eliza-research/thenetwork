import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a carhop gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a carhop in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a car-hop in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a car hop in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 carhops in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two car-hops in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 car  hops in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need carhopping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need car-hopping in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need car hopping in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a carhop")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three carhops").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no carhops needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no carhopping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not car-hopping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: carhopping is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: carhops aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need carhoppingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a car in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hopping in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a carhop in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a car-hop in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two carhops in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a carhop?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

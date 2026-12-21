import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a truck driver gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a truck driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a truck-driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 truck drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two truck drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need truck driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need truck-driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a truckdriver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 truckdrivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need truckdriving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a truck driver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three truck drivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no truck drivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no truck driving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not truck driving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a truck driverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need truck drivingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a truck in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a driver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no truckdrivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not truckdriving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a truckdriverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a truckdriver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a truck driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a truck-driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two truck drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a truck driver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

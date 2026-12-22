import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a delivery driver gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a delivery driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need delivery drivers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a delivery-driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 delivery drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two delivery-drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need delivery driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need delivery-driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a delivery driver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three delivery drivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no delivery drivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no delivery driving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not delivery driving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not delivery-driving").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a delivery driverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need delivery drivingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a delivery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a driver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a delivery driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need delivery drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for delivery-drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring delivery drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two delivery drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need delivery drivers?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal does not assign the category", () => {
  expect(parseGigPosting("post a gig: delivery drivers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: delivery drivers not needed").category).toBeUndefined();
});

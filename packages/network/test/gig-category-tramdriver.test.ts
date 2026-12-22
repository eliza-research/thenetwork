import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tram driver gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a tramdriver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tramdrivers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tram driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tram-driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tram drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tram drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need tramdriving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tram driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tram-driving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tram driver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tram drivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tram drivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tramdriving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tram driving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tram driving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not tram-driving").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tramdriverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tram drivingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tram in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a driver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tram driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tramdriver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tram drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tram driver?")).toBe(false);
});

test("audience-only tram drivers do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two tram drivers in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for 2 tramdrivers in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

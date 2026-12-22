import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ductworker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a ductworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ductworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a duct worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a duct-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ductworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two duct workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need ductwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ductworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need duct work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need duct-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ductworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ductworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ductworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ductwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ductworking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ductwork")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not duct-working").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: ductwork not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: duct workers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: duct work not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not the ductwork").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no need for the ductwork").category).toBeUndefined();
  expect(parseGigPosting("post a gig: don't need the ductwork").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ductworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ductworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ductworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a duct worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a duct-worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ductworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ductworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

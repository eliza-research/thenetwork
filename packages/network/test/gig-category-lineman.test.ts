import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lineman gig reads as labor_moving like an electrician gig", () => {
  expect(parseGigPosting("post a gig: need a lineman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a linewoman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 linemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two lineworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lineman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three linemen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no linemen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a linemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two linemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lineman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("alternate spelling: line worker(s) / line-worker(s)", () => {
  expect(parseGigPosting("post a gig: need a line worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 line workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two line-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

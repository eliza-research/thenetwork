import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a strapmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a strapmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need strapmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a strap maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a strap-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 strap makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two strap makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need strapmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need strap making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need strap-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a strap maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three strap makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no strap makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no strapmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no strap making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not strap making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not strap-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a strapmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need strap makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a strap in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a strap maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a strapmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two strap makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a strap maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare-plural strapmaker requests start a gig", () => {
  expect(isGigCommand("need strapmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for strap makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring strapmakers in Brooklyn, $50/hr")).toBe(true);
});

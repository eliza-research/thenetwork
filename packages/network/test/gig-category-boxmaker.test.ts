import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a boxmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a boxmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need boxmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a box maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a box-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 box makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two box makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need boxmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need box making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need box-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a box maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three box makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no box makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no boxmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no box making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not box making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not box-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a boxmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need box makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a box in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a box maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a boxmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two box makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a box maker?")).toBe(false);
});

test("hiring and postposed-refusal boxmaker forms", () => {
  expect(isGigCommand("hiring a box maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring boxmakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: boxmakers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: box making is not needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

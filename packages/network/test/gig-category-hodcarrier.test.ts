import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hodcarrier gig reads as labor_moving like a mason gig", () => {
  expect(parseGigPosting("post a gig: need a hodcarrier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hodcarriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hodcarriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need hodcarrying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mason in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hodcarrier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hodcarriers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hodcarriers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hodcarrying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dont need hodcarrying").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no hodcarrying needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a hodcarrierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hod in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two hodcarriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hodcarrier?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bricklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

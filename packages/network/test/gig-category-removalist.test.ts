import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a removalist gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a removalist in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 removalists in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two removalists in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need house removals in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need home removal in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need house removal in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need home removals in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need removals in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need removal in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tattoo removal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hair removal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a removalist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three removalists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no removalists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no house removals needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dont need home removals").category).toBeUndefined();
  expect(parseGigPosting("post a gig: house removals not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: without home removal").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need removalsx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no house removals needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a removalistx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need house removalsx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two removalists in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a removalist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});

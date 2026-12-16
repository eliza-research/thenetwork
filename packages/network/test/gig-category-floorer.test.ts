import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a floorer gig reads as labor_moving like a handyman or painter gig", () => {
  expect(parseGigPosting("post a gig: need a floorer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 floorers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two floorers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a refused floorer supplies neither category nor count", () => {
  expect(parseGigPosting("post a gig: no floorers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two floorers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a floorer")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a floorer request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a floorer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two floorers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a floorer?")).toBe(false);
  expect(isGigCommand("We don't need a floorer in Brooklyn, $50/hr")).toBe(false);
});

test("a floor or a floorer lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a floor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a floorerx in Brooklyn, $50/hr").category).toBeUndefined();
});

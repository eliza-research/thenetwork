import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sexton gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a sexton in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sextons in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted sextons supply the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 sextons in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two sextons in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

test("a sexton request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a sexton in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sextons in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sexton?")).toBe(false);
  expect(isGigCommand("We don't need a sexton in Brooklyn, $50/hr")).toBe(false);
});

test("a refused sexton does not supply the category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sexton")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no sextons needed").category).toBeUndefined();
});

test("a sexton lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a sextonx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a zoologist gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a zoologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 zoologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two zoologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a zoologist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a zoologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two zoologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a zoologist?")).toBe(false);
  expect(isGigCommand("We don't need a zoologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused zoologist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a zoologist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: not two zoologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no zoologists needed").category).toBeUndefined();
});

test("a zoologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a zoologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

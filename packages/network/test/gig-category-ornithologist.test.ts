import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ornithologist gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need an ornithologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ornithologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ornithologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an ornithologist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need an ornithologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ornithologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an ornithologist?")).toBe(false);
  expect(isGigCommand("We don't need an ornithologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused ornithologist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor, not an ornithologist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: not two ornithologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no ornithologists needed").category).toBeUndefined();
});

test("an ornithologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need an ornithologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

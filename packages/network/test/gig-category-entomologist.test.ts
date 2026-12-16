import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an entomologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need an entomologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 entomologists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two entomologists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need entomology help in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("an entomologist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need an entomologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two entomologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an entomologist?")).toBe(false);
  expect(isGigCommand("We don't need an entomologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused entomologist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor, not an entomologist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: not two entomologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no entomologists needed").category).toBeUndefined();
});

test("an entomologist lookalike does not read as writing_ops", () => {
  expect(parseGigPosting("post a gig: need an entomologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a dressmaker gig reads like a stylist gig", () => {
  expect(isGigCommand("need a dressmaker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a dressmaker in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", skills: ["dressmaking"],
  });
  expect(parseGigPosting("post a gig: need 2 dressmakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["dressmaking"],
  });
  expect(parseGigPosting("need two dressmakers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseNaturalGigIntent("I'm a dressmaker offering custom gowns")).toMatchObject({
    side: "offering", category: "creative", skills: ["dressmaking"],
  });
});

test("a dressmaker question, refusal, or lookalike is not a dressmaker gig", () => {
  expect(isGigCommand("need a dressmaker?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 photographers, not 3 dressmakers, in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a dressmakerx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a dressmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});

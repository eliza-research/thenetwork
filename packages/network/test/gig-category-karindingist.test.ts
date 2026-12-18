import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a karindingist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a karindingist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 karindingists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(isGigCommand("need 2 karindingists")).toBe(true);
});

test("a karindingist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a karindingistx in Brooklyn, $50/hr").category).toBeUndefined();
});

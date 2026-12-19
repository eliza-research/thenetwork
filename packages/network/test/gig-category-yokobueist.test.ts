import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a yokobueist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a yokobueist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 yokobueists in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted yokobueists start a gig and read as slots", () => {
  expect(isGigCommand("need 2 yokobueists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two yokobueists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two yokobueists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("Do you need two yokobueists?")).toBe(false);
});

test("a refused yokobueist does not set the category or slots", () => {
  const draft = parseGigPosting("post a gig: need 2 florists, not yokobueists, in Brooklyn, $50/hr");
  expect(draft).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need a photographer, no yokobueists, in Brooklyn, $50/hr").category).toBe("photography");
});

test("a yokobue lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a yokobueistx in Brooklyn, $50/hr").category).toBeUndefined();
});

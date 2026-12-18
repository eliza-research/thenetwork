import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a saluangist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a saluangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 saluangists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a saluang player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two saluang players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare saluang or a saluangist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a saluang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saluangistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for saluangists in Brooklyn, $50/hr").category).toBe("tutoring");
});

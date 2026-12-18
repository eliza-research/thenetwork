import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kendangist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a kendangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kendangists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a kendang lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kendangistx in Brooklyn, $50/hr").category).toBeUndefined();
});

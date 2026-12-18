import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a tanpuraist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tanpuraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tanpuraists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tanpura player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tanpura players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a tanpuraist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tanpuraistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tanpura in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kitharaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kitharaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kitharaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a kitharaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kitharaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kithara in Brooklyn, $50/hr").category).toBeUndefined();
});

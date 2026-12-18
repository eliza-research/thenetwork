import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a simikionist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a simikionist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 simikionists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a simikion player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a simikionist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a simikionistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});

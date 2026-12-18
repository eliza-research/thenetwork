import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a saronist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a saronist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 saronists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 saronists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a saronist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a saronistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saron in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a spinetist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a spinetist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 spinetists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a spinetist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a spinetistx in Brooklyn, $50/hr").category).toBeUndefined();
});

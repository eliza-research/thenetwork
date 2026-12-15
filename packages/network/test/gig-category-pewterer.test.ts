import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a pewterer gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need a pewterer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pewterers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("a pewterer lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a pewtererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pewter in Brooklyn, $50/hr").category).toBeUndefined();
});

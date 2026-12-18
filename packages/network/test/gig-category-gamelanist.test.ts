import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gamelanist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gamelanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gamelanists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a gamelanist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gamelanistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gamelan in Brooklyn, $50/hr").category).toBeUndefined();
});

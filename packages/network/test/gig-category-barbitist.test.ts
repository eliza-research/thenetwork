import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a barbitist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a barbitist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 barbitists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a barbitist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a barbitistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a barbitos in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kecapiist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kecapiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kecapiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a kecapiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kecapiistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kecapi in Brooklyn, $50/hr").category).toBeUndefined();
});

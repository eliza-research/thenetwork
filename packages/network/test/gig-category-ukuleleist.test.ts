import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a ukuleleist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a ukuleleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ukuleleists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ukulelist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare ukulele or a ukuleleist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ukulele in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ukuleleistx in Brooklyn, $50/hr").category).toBeUndefined();
});

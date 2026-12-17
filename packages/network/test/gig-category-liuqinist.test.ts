import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a liuqinist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a liuqinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 liuqinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare liuqin or a liuqinist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a liuqin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a liuqinistx in Brooklyn, $50/hr").category).toBeUndefined();
});

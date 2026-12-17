import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a yangqinist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a yangqinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 yangqinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare yangqin or a yangqinist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a yangqin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a yangqinistx in Brooklyn, $50/hr").category).toBeUndefined();
});

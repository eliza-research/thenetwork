import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a taikoist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a taikoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a taiko drummer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a taiko musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a taiko performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 taikoists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 taiko drummers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a taiko lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a taikoistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need taiko in Brooklyn, $50/hr").category).toBeUndefined();
});

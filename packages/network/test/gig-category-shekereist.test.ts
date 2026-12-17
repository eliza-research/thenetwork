import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a shekereist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a shekereist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shekereists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a shekereist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a shekereistx in Brooklyn, $50/hr").category).toBeUndefined();
});

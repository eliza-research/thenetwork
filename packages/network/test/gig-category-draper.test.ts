import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a draper gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a draper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 drapers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need floral help in Brooklyn, $50/hr").category).toBe("creative");
});

test("a draper lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need drapery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a draperx in Brooklyn, $50/hr").category).toBeUndefined();
});

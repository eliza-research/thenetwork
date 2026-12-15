import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an ironmonger gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need an ironmonger in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ironmongers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need floral help in Brooklyn, $50/hr").category).toBe("creative");
});

test("an ironmonger lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need ironmongery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ironmongerx in Brooklyn, $50/hr").category).toBeUndefined();
});

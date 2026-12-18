import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sapeist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a sapeist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sape player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 sapeists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 sape players in Brooklyn, $50/hr").slots).toBe(2);
});

test("a sape lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sapeistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sape in Brooklyn, $50/hr").category).toBeUndefined();
});

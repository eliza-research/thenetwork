import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a lenongist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a lenongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a lenong performer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a lenong actor in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 lenongists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 lenong performers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a lenong lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a lenongistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lenong in Brooklyn, $50/hr").category).toBeUndefined();
});

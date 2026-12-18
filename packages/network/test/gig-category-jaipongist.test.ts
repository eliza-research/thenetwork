import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a jaipongist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a jaipongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jaipong dancer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jaipong musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jaipong performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 jaipongists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 jaipong dancers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a jaipong lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a jaipongistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need jaipong in Brooklyn, $50/hr").category).toBeUndefined();
});

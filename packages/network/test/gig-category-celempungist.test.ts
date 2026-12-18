import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a celempungist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a celempungist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a celempung player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a siter player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 celempungists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 celempung players in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 siter players in Brooklyn, $50/hr").slots).toBe(2);
});

test("a celempung lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a celempungistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a celempung in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a siter in Brooklyn, $50/hr").category).toBeUndefined();
});

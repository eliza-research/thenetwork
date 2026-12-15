import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig location that won't work is not the gig location", () => {
  expect(parseGigPosting("need a mover in Brooklyn, my apartment won't work, at a venue").privateHome).toBe(false);
  expect(parseGigPosting("need a mover in Brooklyn, in-home won't work, venue only").privateHome).toBe(false);
  expect(parseGigPosting("need a mover in Brooklyn, at a venue won't work, my apartment").privateHome).toBe(true);
});

test("a stated gig location is unchanged", () => {
  expect(parseGigPosting("need a cleaner at my apartment").privateHome).toBe(true);
  expect(parseGigPosting("need a chef at a venue").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, my apartment is not possible, at a venue").privateHome).toBe(false);
});

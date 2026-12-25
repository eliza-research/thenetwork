import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a refused private-home list saves neither home", () => {
  expect(parseGigPosting("need a mover, $50/hr, my home and your home are not available, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, my home and your home aren't available, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, my home and your home are no longer available, at a venue in Brooklyn").privateHome).toBe(false);
});

test("stated and singly refused homes are unchanged", () => {
  expect(parseGigPosting("need a mover, $50/hr, my home and your home are available in Brooklyn").privateHome).toBe(true);
  expect(parseGigPosting("need a mover, $50/hr, at my home in Brooklyn").privateHome).toBe(true);
  expect(parseGigPosting("need a mover, $50/hr, not at my home, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, my home is not available, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, my home or your home is not available, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, at a venue in Brooklyn").privateHome).toBe(false);
  expect(parseGigPosting("need a mover, $50/hr, remote in Brooklyn").privateHome).toBeUndefined();
});

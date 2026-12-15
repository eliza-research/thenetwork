import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stated count of roofers reads as slots like other counted trades", () => {
  expect(parseGigPosting("post a gig: need 2 roofers in Brooklyn, $300/day").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two roofers in Brooklyn, $300/day").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 plumbers in Brooklyn, $300/day").slots).toBe(2);
});

test("counted roofers reach the same gig intake as counted plumbers", () => {
  expect(isGigCommand("need 2 roofers in Brooklyn, $300/day")).toBe(true);
  expect(isGigCommand("need two roofers in Brooklyn, $300/day")).toBe(true);
  expect(isGigCommand("Do you need 2 roofers?")).toBe(false);
  expect(parseGigPosting("post a gig: $75 roofer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $300/day").slots).toBeUndefined();
});

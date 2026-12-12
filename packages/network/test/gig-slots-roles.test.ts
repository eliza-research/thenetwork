import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stated count of a gig role reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 designers, $50/hr remote").slots).toBe(3);
  expect(parseGigPosting("post a gig: need two tutors in Brooklyn, $40/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 handymen in Brooklyn, $50/hr").slots).toBe(2);
});

test("role counts reach the same gig intake as mover counts", () => {
  expect(isGigCommand("need 2 photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two photographers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").slots).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hurdygurdist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a hurdygurdist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hurdygurdists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("unrelated gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a cleaner, $50/hr in Brooklyn, confirm in writing").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a hurdygurdistx in Brooklyn, $50/hr").category).toBeUndefined();
});

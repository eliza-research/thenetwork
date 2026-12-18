import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sazist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sazist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sazists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a saz player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

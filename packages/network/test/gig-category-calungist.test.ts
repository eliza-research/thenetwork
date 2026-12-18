import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a calungist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a calungist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 calungists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a calung player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 calung players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare calung or a calungist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a calung in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a calungistx in Brooklyn, $50/hr").category).toBeUndefined();
});

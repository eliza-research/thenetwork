import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a marawisist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a marawisist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 marawisists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a marawis player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two marawis players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare marawis or a marawisist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a marawis in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a marawisistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for marawisists in Brooklyn, $50/hr").category).toBe("tutoring");
});

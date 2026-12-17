import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a glass harmonicaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a glass harmonicaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a glassharmonicaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need glass harmonicaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("an unrelated gig category is unchanged", () => {
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBeUndefined();
});

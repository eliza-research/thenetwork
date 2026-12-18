import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a tarawangsaist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a tarawangsaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tarawangsaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tarawangsa player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two tarawangsa players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare tarawangsa or a tarawangsaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tarawangsa in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tarawangsaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for tarawangsaists in Brooklyn, $50/hr").category).toBe("tutoring");
});

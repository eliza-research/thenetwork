import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sistrumist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sistrumist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sistrumists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sistrum player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sistrumist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sistrumistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});

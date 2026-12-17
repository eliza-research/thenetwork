import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an ondist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an ondist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ondists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an ondes martenot player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

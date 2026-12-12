import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a florist gig reads as creative like a floral gig", () => {
  expect(parseGigPosting("post a gig: need a florist for a wedding, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 florists, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need floral arrangements, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a stylist, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mural, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a floristx, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a virginalist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a virginalist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 virginalists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cleaner, $50/hr in Brooklyn, confirm in writing").category).toBeUndefined();
});

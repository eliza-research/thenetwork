import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a langgamist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a langgamist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a langgam singer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a langgam performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 langgamists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 langgam singers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a langgam lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a langgamistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need langgam in Brooklyn, $50/hr").category).toBeUndefined();
});

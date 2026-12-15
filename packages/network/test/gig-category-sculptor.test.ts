import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sculptor gig reads as creative like an illustrator or musician gig", () => {
  expect(parseGigPosting("post a gig: need a sculptor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sculptors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sculptor lookalike does not read as creative and other categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a sculptorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

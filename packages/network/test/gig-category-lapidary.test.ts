import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a lapidary gig reads as creative like an illustrator or stylist gig", () => {
  expect(parseGigPosting("post a gig: need a lapidary in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lapidaries in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a lapidary lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a lapidaryx in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an embroiderer gig reads as creative like an illustrator or stylist gig", () => {
  expect(parseGigPosting("post a gig: need an embroiderer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 embroiderers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("an embroiderer lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an embroidererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an embroiderersx in Brooklyn, $50/hr").category).toBeUndefined();
});

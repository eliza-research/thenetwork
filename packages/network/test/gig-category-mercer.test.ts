import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a mercer gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a mercer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mercers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need floral help in Brooklyn, $50/hr").category).toBe("creative");
});

test("a mercer lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mercerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

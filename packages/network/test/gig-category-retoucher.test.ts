import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a retoucher gig reads as photography like a photographer gig", () => {
  expect(parseGigPosting("post a gig: need a retoucher in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need 2 retouchers in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});

test("a retoucher lookalike does not read as a photography gig", () => {
  expect(parseGigPosting("post a gig: need a retoucherx in Brooklyn, $50/hr").category).toBeUndefined();
});

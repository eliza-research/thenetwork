import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a dangdutist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a dangdutist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a dangdut singer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a dangdut performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 dangdutists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 dangdut singers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a dangdut lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a dangdutistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need dangdut in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coppersmith gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a coppersmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coppersmiths in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("bare copper or a coppersmith lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need copper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coppersmithx in Brooklyn, $50/hr").category).toBeUndefined();
});

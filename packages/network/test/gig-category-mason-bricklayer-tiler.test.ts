import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a mason, bricklayer or tiler gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a mason in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 masons in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bricklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 bricklayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tilers in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("lookalikes and other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need mason jars in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});

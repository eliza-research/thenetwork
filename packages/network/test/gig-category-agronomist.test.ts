import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an agronomist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need an agronomist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 agronomists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 agronomists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an agronomy topic or an agronomist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need an agronomy talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an agronomistx in Brooklyn, $50/hr").category).toBeUndefined();
});

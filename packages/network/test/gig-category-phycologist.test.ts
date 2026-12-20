import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a phycologist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need a phycologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 phycologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a phycologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a phycologistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a phycology in Brooklyn, $50/hr").category).toBeUndefined();
});

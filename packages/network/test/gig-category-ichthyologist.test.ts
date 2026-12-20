import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an ichthyologist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need an ichthyologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ichthyologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ichthyologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an ichthyology topic or an ichthyologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need an ichthyology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ichthyologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

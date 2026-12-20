import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a lichenologist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need a lichenologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lichenologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lichenologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a lichenology topic or a lichenologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a lichenology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lichenologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

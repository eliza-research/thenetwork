import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a parasitologist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need a parasitologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 parasitologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 parasitologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a parasitology topic or a parasitologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a parasitology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a parasitologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

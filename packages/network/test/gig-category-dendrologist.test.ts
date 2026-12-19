import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a dendrologist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need a dendrologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dendrologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dendrologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a dendrology topic or a dendrologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a dendrology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dendrologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

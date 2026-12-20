import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a herpetologist gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a herpetologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 herpetologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 herpetologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a herpetology topic or a herpetologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a herpetology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a herpetologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

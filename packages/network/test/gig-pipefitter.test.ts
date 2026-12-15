import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a pipefitter gig reads as labor_moving like a plumber or painter gig", () => {
  expect(parseGigPosting("post a gig: need a pipefitter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pipefitters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("pipefitter counts read as slots and reach gig intake", () => {
  expect(parseGigPosting("post a gig: need 2 pipefitters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two pipefitters in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a pipefitter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 pipefitters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two pipefitters?")).toBe(false);
});

test("a pipefitter offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a pipefitter offering pipe repairs in Brooklyn, $50/hr")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
});

test("bare pipe or a pipefitter lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need pipe in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pipefitterx in Brooklyn, $50/hr").category).toBeUndefined();
});

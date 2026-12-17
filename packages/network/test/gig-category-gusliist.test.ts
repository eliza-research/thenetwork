import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gusliist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gusliist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gusliists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted gusliists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 gusliists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two gusliists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a gusliist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gusliists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a gusliist?")).toBe(false);
});

test("a refused gusliist does not set the category, and lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a photographer, not a gusliist, in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a gusli in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gusliistx in Brooklyn, $50/hr").category).toBeUndefined();
});

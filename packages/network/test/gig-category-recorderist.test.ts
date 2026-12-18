import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a recorderist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a recorderist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 recorderists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted recorderists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 recorderists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two recorderists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a recorderist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 recorderists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a recorderist?")).toBe(false);
});

test("a refused recorderist count does not set slots or category", () => {
  const draft = parseGigPosting("post a gig: need 2 photographers, not 3 recorderists, in Brooklyn, $50/hr");
  expect(draft.slots).toBe(2);
  expect(draft.category).toBe("photography");
});

test("the instrument alone or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a recorder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a recorderistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 recorderistxs in Brooklyn, $50/hr").slots).toBeUndefined();
});

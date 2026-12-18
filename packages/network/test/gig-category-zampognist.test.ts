import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a zampognist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a zampognist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 zampognists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted zampognists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 zampognists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two zampognists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a zampognist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 zampognists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a zampognist?")).toBe(false);
});

test("a refused zampognist count does not set slots or category", () => {
  const draft = parseGigPosting("post a gig: need 2 photographers, not 3 zampognists, in Brooklyn, $50/hr");
  expect(draft.slots).toBe(2);
  expect(draft.category).toBe("photography");
});

test("the instrument alone or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a zampogna in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a zampognistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 zampognistxs in Brooklyn, $50/hr").slots).toBeUndefined();
});

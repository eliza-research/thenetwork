import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cellist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cellist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cellists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted cellists set the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 cellists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two cellists in Brooklyn, $50/hr").slots).toBe(2);
  expect(gigSlotAnswer("2 cellists")).toBe(2);
});

test("asking for a cellist starts a gig, a question does not", () => {
  expect(isGigCommand("need a cellist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 cellists in Brooklyn")).toBe(true);
  expect(isGigCommand("need a cellist?")).toBe(false);
});

test("a refused cellist count does not override the requested one", () => {
  const draft = parseGigPosting("post a gig: need 1 cellist, not 2 cellists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("creative");
  expect(draft.slots).toBe(1);
});

test("a cellist lookalike does not read as creative or start a gig", () => {
  expect(parseGigPosting("post a gig: need a cellistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a cellistx in Brooklyn")).toBe(false);
});

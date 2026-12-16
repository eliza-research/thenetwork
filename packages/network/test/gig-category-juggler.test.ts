import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a juggler gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a juggler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jugglers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted jugglers set the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 jugglers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two jugglers in Brooklyn, $50/hr").slots).toBe(2);
  expect(gigSlotAnswer("2 jugglers")).toBe(2);
});

test("asking for a juggler starts a gig, a question does not", () => {
  expect(isGigCommand("need a juggler in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 jugglers in Brooklyn")).toBe(true);
  expect(isGigCommand("need a juggler?")).toBe(false);
});

test("a refused juggler count does not override the requested one", () => {
  const draft = parseGigPosting("post a gig: need 1 juggler, not 2 jugglers, in Brooklyn, $50/hr");
  expect(draft.category).toBe("creative");
  expect(draft.slots).toBe(1);
});

test("a juggler lookalike does not read as creative or start a gig", () => {
  expect(parseGigPosting("post a gig: need a jugglerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a jugglerx in Brooklyn")).toBe(false);
});

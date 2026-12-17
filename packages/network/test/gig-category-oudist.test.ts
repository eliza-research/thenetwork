import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oudist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an oudist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an oud player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted oudists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 oudists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two oud players in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing an oudist starts a gig, singular or counted", () => {
  expect(isGigCommand("need an oudist in Brooklyn")).toBe(true);
  expect(isGigCommand("need an oud player in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 oudists in Brooklyn")).toBe(true);
});

test("a refused oudist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 oudists, not 5 oudists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("oudist lookalikes do not read as creative", () => {
  expect(parseGigPosting("post a gig: need an oudistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an oudistx in Brooklyn")).toBe(false);
  expect(isGigCommand("need a loud player in Brooklyn")).toBe(false);
});

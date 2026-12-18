import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kolintangist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kolintangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kolintang player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted kolintangists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 kolintangists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two kolintang players in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a kolintangist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a kolintangist in Brooklyn")).toBe(true);
  expect(isGigCommand("need a kolintang player in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 kolintangists in Brooklyn")).toBe(true);
});

test("a refused kolintangist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 kolintangists, not 5 kolintangists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("kolintangist lookalikes do not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kolintangistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a kolintangistx in Brooklyn")).toBe(false);
  expect(isGigCommand("need a kolintang playersx in Brooklyn")).toBe(false);
});

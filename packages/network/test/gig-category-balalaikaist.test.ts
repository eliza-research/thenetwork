import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a balalaikaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a balalaikaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a balalaika player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted balalaikaists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 balalaikaists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two balalaika players in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a balalaikaist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a balalaikaist in Brooklyn")).toBe(true);
  expect(isGigCommand("need a balalaika player in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 balalaikaists in Brooklyn")).toBe(true);
});

test("a refused balalaikaist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 balalaikaists, not 5 balalaikaists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("balalaikaist lookalikes do not read as creative", () => {
  expect(parseGigPosting("post a gig: need a balalaikaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a balalaikaistx in Brooklyn")).toBe(false);
  expect(isGigCommand("need a balalaika playersx in Brooklyn")).toBe(false);
});

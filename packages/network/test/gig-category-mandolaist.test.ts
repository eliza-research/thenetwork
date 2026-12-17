import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mandolaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a mandolaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mandola player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted mandolaists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 mandolaists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two mandola players in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a mandolaist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a mandolaist in Brooklyn")).toBe(true);
  expect(isGigCommand("need a mandola player in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 mandolaists in Brooklyn")).toBe(true);
});

test("a refused mandolaist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 mandolaists, not 5 mandolaists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("mandolaist lookalikes do not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mandolaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mandolaistx in Brooklyn")).toBe(false);
  expect(isGigCommand("need a mandola playersx in Brooklyn")).toBe(false);
});

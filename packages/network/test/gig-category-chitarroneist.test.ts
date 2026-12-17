import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chitarroneist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a chitarroneist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a chitarrone player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted chitarroneists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 chitarroneists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two chitarrone players in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a chitarroneist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a chitarroneist in Brooklyn")).toBe(true);
  expect(isGigCommand("need a chitarrone player in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 chitarroneists in Brooklyn")).toBe(true);
});

test("a refused chitarroneist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 chitarroneists, not 5 chitarroneists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("chitarroneist lookalikes do not read as creative", () => {
  expect(parseGigPosting("post a gig: need a chitarroneistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a chitarroneistx in Brooklyn")).toBe(false);
  expect(isGigCommand("need a chitarrone playersx in Brooklyn")).toBe(false);
});

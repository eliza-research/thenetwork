import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an organist gig reads as creative like a musician", () => {
  expect(parseGigPosting("post a gig: need an organist for a wedding, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need organists, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician, $50/hr").category).toBe("creative");
});

test("organist counts read as slots and singular intake starts a gig", () => {
  expect(parseGigPosting("post a gig: need 2 organists, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two organists, $50/hr").slots).toBe(2);
  expect(isGigCommand("need an organist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 organists, $50/hr")).toBe(true);
  expect(isGigCommand("need an organist?")).toBe(false);
});

test("a refused organist count is not slots, and an organist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a musician, not 2 organists, $50/hr").slots).toBeUndefined();
  expect(parseNaturalGigIntent("I'm an organist offering wedding music, $50/hr")).toMatchObject({
    side: "offering",
    category: "creative",
  });
});

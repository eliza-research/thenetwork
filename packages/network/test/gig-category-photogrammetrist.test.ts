import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a photogrammetrist gig reads as photography like a photographer gig", () => {
  expect(parseGigPosting("post a gig: need a photogrammetrist in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need 2 photogrammetrists in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need photogrammetry help in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});

test("a counted photogrammetrist request reads as gig slots", () => {
  expect(isGigCommand("need two photogrammetrists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two photogrammetrists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
});

test("a photogrammetrist lookalike does not read as photography", () => {
  expect(parseGigPosting("post a gig: need a photogrammetristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a photogram in Brooklyn, $50/hr").category).toBeUndefined();
});

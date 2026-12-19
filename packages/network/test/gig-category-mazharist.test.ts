import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mazharist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a mazharist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mazharists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted mazharists supply the slot count and start a gig command", () => {
  expect(parseGigPosting("post a gig: need 2 mazharists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mazharists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 mazharists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mazharists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two mazharists?")).toBe(false);
});

test("a refused mazharist does not supply category or count", () => {
  expect(parseGigPosting("post a gig: no mazharists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two mazharists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a mazharist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a mazharist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mazharistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mazhar in Brooklyn, $50/hr").category).toBeUndefined();
});

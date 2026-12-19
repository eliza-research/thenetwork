import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gudokist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a gudokist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gudokists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted gudokists supply the slots and start a gig command", () => {
  expect(parseGigPosting("post a gig: need two gudokists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: three slots for gudokists")).toMatchObject({ category: "creative", slots: 3 });
  expect(isGigCommand("need 2 gudokists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two gudokists?")).toBe(false);
});

test("a refused gudokist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gudokist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no gudokists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two gudokists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a bare gudok or a gudokist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gudok in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gudokistx in Brooklyn, $50/hr").category).toBeUndefined();
});

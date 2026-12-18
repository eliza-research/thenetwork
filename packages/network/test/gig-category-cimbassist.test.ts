import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cimbassist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cimbassist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cimbassists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("cimbassists count as gig slots and a gig command", () => {
  expect(parseGigPosting("post a gig: need 2 cimbassists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a cimbassist")).toBe(true);
  expect(isGigCommand("need 2 cimbassists")).toBe(true);
});

test("a cimbassist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a cimbassistx in Brooklyn, $50/hr").category).toBeUndefined();
});

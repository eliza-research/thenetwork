import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cavaquinhoist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a cavaquinhoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cavaquinhoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cavaquinhoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("cavaquinhoist starts a gig, and a refused cavaquinhoist does not supply category or count", () => {
  expect(isGigCommand("need a cavaquinhoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cavaquinhoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a cavaquinhoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cavaquinhoists needed").category).toBeUndefined();
});

test("a cavaquinhoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a cavaquinhoistx in Brooklyn, $50/hr").category).toBeUndefined();
});

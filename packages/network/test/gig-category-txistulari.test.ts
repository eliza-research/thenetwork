import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a txistulari gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a txistulari in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 txistularis in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two txistularis in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("txistulari starts a gig, and a refused txistulari does not supply category or count", () => {
  expect(isGigCommand("need a txistulari in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 txistularis in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a txistulari")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no txistularis needed").category).toBeUndefined();
});

test("a txistulari lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a txistularix in Brooklyn, $50/hr").category).toBeUndefined();
});

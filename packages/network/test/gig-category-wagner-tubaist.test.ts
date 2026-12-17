import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wagner-tubaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a wagner-tubaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a wagner tubaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 wagner tubaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two wagner-tubaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("wagner-tubaist starts a gig, and a refused wagner-tubaist does not supply category or count", () => {
  expect(isGigCommand("need a wagner-tubaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a wagner tubaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 wagner tubaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a wagner tubaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no wagner-tubaists needed").category).toBeUndefined();
});

test("a wagner-tubaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a wagner-tubaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

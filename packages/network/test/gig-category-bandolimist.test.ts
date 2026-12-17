import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bandolimist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a bandolimist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bandolimists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bandolimists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bandolimist starts a gig, and a refused bandolimist does not supply category or count", () => {
  expect(isGigCommand("need a bandolimist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bandolimists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bandolimist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bandolimists needed").category).toBeUndefined();
});

test("a bandolimist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bandolimistx in Brooklyn, $50/hr").category).toBeUndefined();
});

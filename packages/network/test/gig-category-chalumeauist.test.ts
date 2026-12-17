import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a chalumeauist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a chalumeauist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chalumeauists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two chalumeauists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("chalumeauist starts a gig, and a refused chalumeauist does not supply category or count", () => {
  expect(isGigCommand("need a chalumeauist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chalumeauists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a chalumeauist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no chalumeauists needed").category).toBeUndefined();
});

test("a chalumeauist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a chalumeauistx in Brooklyn, $50/hr").category).toBeUndefined();
});

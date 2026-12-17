import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beatmaker gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a beatmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 beatmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a beat maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two beatmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("beatmaker starts a gig, counted or singular, but not as a question", () => {
  expect(isGigCommand("need a beatmaker in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 beatmakers in Brooklyn")).toBe(true);
  expect(isGigCommand("need a beatmaker?")).toBe(false);
});

test("a refused beatmaker does not supply category or count", () => {
  expect(parseGigPosting("post a gig: not 2 beatmakers, need 3 tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no beatmakers needed").category).toBeUndefined();
});

test("a bare beat or a beatmaker lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a beat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a beatmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

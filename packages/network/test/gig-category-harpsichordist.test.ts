import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a harpsichordist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a harpsichordist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 harpsichordists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two harpsichordists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("harpsichordist requests start a gig, refused ones do not supply category or count", () => {
  expect(isGigCommand("need a harpsichordist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 harpsichordists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: not two harpsichordists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no harpsichordists needed").category).toBeUndefined();
  expect(isGigCommand("Need a harpsichordist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

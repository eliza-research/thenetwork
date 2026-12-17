import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bouzoukiist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a bouzoukiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bouzouki player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted bouzoukiists set the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 bouzoukiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bouzouki players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("asking for a bouzoukiist starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("Need a bouzoukiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need 2 bouzoukiists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bouzoukiist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bouzoukiist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a bouzoukiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bouzoukiistx in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a glockenspielist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a glockenspielist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a glockenspiel player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted glockenspielists set the slot count", () => {
  expect(parseGigPosting("post a gig: need 2 glockenspielists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two glockenspiel players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("asking for a glockenspielist starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("Need a glockenspielist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need 2 glockenspielists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a glockenspielist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a glockenspielist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a glockenspielist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a glockenspielistx in Brooklyn, $50/hr").category).toBeUndefined();
});

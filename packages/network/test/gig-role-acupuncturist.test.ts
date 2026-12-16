import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an acupuncturist gig starts intake like other named roles", () => {
  expect(isGigCommand("need an acupuncturist in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need 2 acupuncturists in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need two acupuncturists in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("Do you need an acupuncturist?")).toBe(false);
});

test("a stated count of acupuncturists reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 acupuncturists in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two acupuncturists in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need an acupuncturist in Brooklyn, $80/hr").slots).toBeUndefined();
});

test("a refused acupuncturist count is not slots and a lookalike does not count", () => {
  expect(parseGigPosting("post a gig: need an acupuncturist, not 2 acupuncturists, $80/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 acupuncturistsx in Brooklyn, $80/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not an acupuncturist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("an acupuncturist offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm an acupuncturist offering sessions in Brooklyn")?.side).toBe("offering");
});

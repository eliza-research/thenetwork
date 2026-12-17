import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tresist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tresist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tresists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tres cubano player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two tres cubano players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("tresist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two tresists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a tresist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no tresists needed").category).toBeUndefined();
  expect(isGigCommand("need a tresist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tres cubano player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tresists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tresist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

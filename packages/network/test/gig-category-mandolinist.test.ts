import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mandolinist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a mandolinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mandolinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mandolinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("mandolinist gigs start like other counted roles, and refusals do not", () => {
  expect(isGigCommand("need a mandolinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mandolinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mandolinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mandolinist?")).toBe(false);
  expect(isGigCommand("We don't need a mandolinist in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: no mandolinists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a mandolinist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor for mandolinists").category).toBe("tutoring");
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a komuzist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a komuzist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 komuzists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a komuz player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two komuz players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("komuzist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two komuzists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a komuzist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no komuzists needed").category).toBeUndefined();
  expect(isGigCommand("need a komuzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 komuzists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a komuzist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

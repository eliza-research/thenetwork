import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a langeleikist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a langeleikist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 langeleikists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a langeleik player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused langeleikist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two langeleikists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a langeleikist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a langeleikist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no langeleikists needed").category).toBeUndefined();
  expect(isGigCommand("need a langeleikist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a langeleik player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 langeleikists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a langeleikist?")).toBe(false);
  expect(isGigCommand("We don't need a langeleikist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare langeleik or a langeleikist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a langeleik in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a langeleikistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

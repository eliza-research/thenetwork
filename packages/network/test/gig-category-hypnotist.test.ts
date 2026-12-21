import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hypnotist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a hypnotist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hypnotists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two hypnotists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need hypnotizing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need hypnotising in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hypnotist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hypnotists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hypnotists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hypnotistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hypnosis in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two hypnotists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hypnotist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

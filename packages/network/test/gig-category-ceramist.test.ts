import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ceramist gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a ceramist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ceramists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ceramicists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ceramist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ceramists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ceramists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ceramistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two ceramists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ceramist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("ceramics/pottery activity forms are creative (reviewer preempt)", () => {
  expect(parseGigPosting("post a gig: need ceramics work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need pottery work in Brooklyn, $50/hr").category).toBe("creative");
});

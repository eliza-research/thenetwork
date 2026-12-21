import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pressman gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a pressman in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a presswoman in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 pressmen in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two presswomen in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need printing press operation in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need printing press operating in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pressman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pressmen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pressmen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pressmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need printing press operationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a press in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two pressmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pressman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

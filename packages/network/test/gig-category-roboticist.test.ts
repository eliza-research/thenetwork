import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a roboticist gig reads as dev_design like a software engineer gig", () => {
  expect(parseGigPosting("post a gig: need a roboticist in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 roboticists in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need two roboticists in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need a software engineer in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a roboticist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three roboticists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no roboticists needed").category).toBeUndefined();
  expect(isGigCommand("need two roboticists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a roboticist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

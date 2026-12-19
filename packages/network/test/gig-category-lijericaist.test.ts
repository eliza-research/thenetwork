import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lijericaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a lijericaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lijericaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two lijericaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a lijericaist request starts a gig, a question or refusal does not supply one", () => {
  expect(isGigCommand("need a lijericaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lijericaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a lijericaist?")).toBe(false);
  expect(parseGigPosting("post a gig: no lijericaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a lijericaist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a lijerica in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lijericaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

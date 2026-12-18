import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shichirikiist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a shichirikiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shichirikiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the requested shichirikiist count determines the slots", () => {
  expect(parseGigPosting("post a gig: need 1 shichirikiist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two shichirikiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 shichirikiists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two shichirikiists?")).toBe(false);
});

test("a refused shichirikiist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shichirikiist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no shichirikiists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two shichirikiists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for shichirikiists").category).toBe("tutoring");
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a shichiriki in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shichirikiistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

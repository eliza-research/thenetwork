import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pawnbroker gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need a pawnbroker in Brooklyn, $25/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 pawnbrokers in Brooklyn, $25/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two pawnbrokers in Brooklyn, $25/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $25/hr").category).toBe("writing_ops");
});

test("a refused pawnbroker does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pawnbroker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no pawnbrokers needed").category).toBeUndefined();
});

test("a pawnbroker request starts a gig, a question or a bare pawn does not", () => {
  expect(isGigCommand("need a pawnbroker in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("need 3 pawnbrokers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a pawnbroker?")).toBe(false);
  expect(isGigCommand("need a pawn in Brooklyn")).toBe(false);
  expect(parseGigPosting("post a gig: need a pawnbrokerx in Brooklyn, $25/hr").category).toBeUndefined();
});

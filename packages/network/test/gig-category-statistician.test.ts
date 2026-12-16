import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a statistician gig reads as writing_ops like a research assistant", () => {
  expect(parseGigPosting("post a gig: need a statistician for a survey report, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 statisticians, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 statisticians, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two statisticians, $50/hr").slots).toBe(2);
});

test("statistician starts a gig, refused/question forms do not", () => {
  expect(isGigCommand("need a statistician")).toBe(true);
  expect(isGigCommand("looking for 2 statisticians")).toBe(true);
  expect(isGigCommand("Do you need a statistician?")).toBe(false);
  expect(parseGigPosting("post a gig: need a mover, not 2 statisticians, $50/hr").slots).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

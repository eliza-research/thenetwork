import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an economist gig reads as writing_ops like a research assistant", () => {
  expect(parseGigPosting("post a gig: need an economist for a market report, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 economists, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 economists, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two economists, $50/hr").slots).toBe(2);
});

test("economist starts a gig, refused/question forms do not", () => {
  expect(isGigCommand("need an economist")).toBe(true);
  expect(isGigCommand("looking for 2 economists")).toBe(true);
  expect(isGigCommand("Do you need an economist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a mover, not 2 economists, $50/hr").slots).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mathematician gig reads as writing_ops like a research assistant", () => {
  expect(parseGigPosting("post a gig: need a mathematician for a proof review, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 mathematicians, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 mathematicians, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two mathematicians, $50/hr").slots).toBe(2);
});

test("mathematician starts a gig, refused/question forms do not", () => {
  expect(isGigCommand("need a mathematician")).toBe(true);
  expect(isGigCommand("looking for 2 mathematicians")).toBe(true);
  expect(isGigCommand("Do you need a mathematician?")).toBe(false);
  expect(parseGigPosting("post a gig: need a mover, not 2 mathematicians, $50/hr").slots).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a math tutor, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

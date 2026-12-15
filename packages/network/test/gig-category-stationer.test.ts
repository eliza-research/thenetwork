import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a stationer gig reads as writing_ops like writer or proofreader", () => {
  expect(parseGigPosting("post a gig: need a stationer, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 stationers, $50/hr").category).toBe("writing_ops");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a proofreader, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

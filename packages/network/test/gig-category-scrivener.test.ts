import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a scrivener gig reads as writing_ops like a writer or editor gig", () => {
  expect(parseGigPosting("post a gig: need a scrivener for my documents, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 scriveners, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an editor, $50/hr").category).toBe("writing_ops");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a proofreader or bookkeeper gig reads as writing_ops like proofread or bookkeep", () => {
  expect(parseGigPosting("post a gig: need a proofreader for my manuscript, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 proofreaders, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need proofreading for a report, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bookkeepers, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bookkeeping help, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need someone to proofread this, $50/hr").category).toBe("writing_ops");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an editor, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

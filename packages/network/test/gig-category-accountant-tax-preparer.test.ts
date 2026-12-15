import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an accountant or tax preparer gig reads as writing_ops like a bookkeeper", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an accountant, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need accountants, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need accounting help, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tax preparer, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need tax preparers, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need tax preparation, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a CPA, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need CPAs, $50/hr").category).toBe("writing_ops");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});

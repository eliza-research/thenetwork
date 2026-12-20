import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a geologist gig reads as writing_ops like other science roles", () => {
  expect(parseGigPosting("post a gig: need a geologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 geologists in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 geologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a proofreader in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a geology topic or a geologist lookalike does not read as writing_ops", () => {
  expect(parseGigPosting("post a gig: need a geology talk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a geologistx in Brooklyn, $50/hr").category).toBeUndefined();
});

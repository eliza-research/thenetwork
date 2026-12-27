import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.js";

describe("data annotator gigs", () => {
  test("a data annotator gig reads as writing_ops", () => {
    expect(parseGigPosting("post a gig: need a data annotator in Brooklyn, $50/hr").category).toBe("writing_ops");
  });

  test("counted data annotator gigs read as writing_ops", () => {
    expect(parseGigPosting("post a gig: need 2 data annotators, $50/hr").category).toBe("writing_ops");
  });

  test("data annotation gigs read as writing_ops", () => {
    expect(parseGigPosting("post a gig: need data annotation for a dataset, $50/hr").category).toBe("writing_ops");
  });
});

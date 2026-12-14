import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coder gig reads as dev_design", () => {
  expect(parseGigPosting("post a gig: need a coder in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 coders in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a developer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need code in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a decoder in Brooklyn, $50/hr").category).toBeUndefined();
});

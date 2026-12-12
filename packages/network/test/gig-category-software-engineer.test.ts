import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A software engineer is the sibling of the already-read developer role;
// with no category hint the draft carried no category and the poster was
// asked for a category they already stated.
test("a software engineer gig reads as dev_design", () => {
  expect(parseGigPosting("post a gig: need a software engineer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 software engineers in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a developer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need an engineer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need software in Brooklyn, $50/hr").category).toBeUndefined();
});

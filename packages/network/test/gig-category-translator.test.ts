import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a translator or interpreter gig reads as writing_ops like an editor", () => {
  expect(parseGigPosting("post a gig: need a translator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a spanish translator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an interpreter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need translation help in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an editor in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a react developer for a translation app in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});

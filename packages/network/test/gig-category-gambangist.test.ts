import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gambangist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a gambangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gambangists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a gambang player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gambang players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare gambang or a gambangist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gambang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gambangistx in Brooklyn, $50/hr").category).toBeUndefined();
});

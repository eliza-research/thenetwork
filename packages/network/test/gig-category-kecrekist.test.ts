import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kecrekist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need a kecrekist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kecrekists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a kecrek player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kecrek players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare kecrek or a kecrekist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kecrek in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kecrekistx in Brooklyn, $50/hr").category).toBeUndefined();
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a disc jockey gig reads like a dj gig", () => {
  expect(parseGigPosting("post a gig: need a disc jockey in Brooklyn, $800 fixed").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 disc jockeys in Brooklyn, $800 fixed").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 disc jockeys in Brooklyn, $800 fixed").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two disc jockeys in Brooklyn, $800 fixed").slots).toBe(2);
  expect(isGigCommand("need a disc jockey for our wedding in Brooklyn, $800 fixed")).toBe(true);
  expect(isGigCommand("need 2 disc jockeys for our wedding in Brooklyn, $800 fixed")).toBe(true);
  expect(parseNaturalGigIntent("I'm a disc jockey offering wedding sets in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a disc jockey offering wedding sets in Brooklyn")?.category).toBe("audio_video");
});

test("a bare jockey or a disc jockey lookalike does not read as a dj gig", () => {
  expect(parseGigPosting("post a gig: need a jockey in Brooklyn, $800 fixed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a disc jockeyx in Brooklyn, $800 fixed").category).toBeUndefined();
  expect(isGigCommand("need a jockey for our wedding in Brooklyn, $800 fixed")).toBe(false);
});

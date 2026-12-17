import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a suonaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a suonaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 suonaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted suonaists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 suonaists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two suonaists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a suonaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 suonaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a suonaist?")).toBe(false);
});

test("a refused suonaist does not set the category, and lookalikes do not match", () => {
  expect(parseGigPosting("post a gig: need a photographer, not a suonaist, in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a suona in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a suonaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

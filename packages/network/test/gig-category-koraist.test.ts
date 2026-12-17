import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a koraist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a koraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kora player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 koraists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted koraists set slots, spelled out or numeric", () => {
  expect(parseGigPosting("post a gig: need 2 koraists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two kora players in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a koraist starts a gig, refusing one does not claim the category", () => {
  expect(isGigCommand("need a koraist")).toBe(true);
  expect(isGigCommand("need a kora player")).toBe(true);
  expect(isGigCommand("need 2 koraists")).toBe(true);
  expect(parseGigPosting("post a gig: need a bartender, not a koraist, in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare kora or a koraist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kora in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a koraistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a koraistx")).toBe(false);
});

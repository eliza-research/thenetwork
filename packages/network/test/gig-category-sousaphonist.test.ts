import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sousaphonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sousaphonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sousaphonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated sousaphonist count is read as slots", () => {
  expect(parseGigPosting("post a gig: need two sousaphonists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 sousaphonists in Brooklyn, $50/hr").slots).toBe(3);
});

test("needing a sousaphonist starts a gig, but a question does not", () => {
  expect(isGigCommand("I need a sousaphonist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 sousaphonists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a sousaphonist?")).toBe(false);
});

test("a refused sousaphonist does not set the category or slots", () => {
  const draft = parseGigPosting("post a gig: need a cleaner, not 2 sousaphonists, in Brooklyn, $50/hr");
  expect(draft.category).toBeUndefined();
  expect(draft.slots).toBeUndefined();
});

import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mime artist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a mime artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mime artists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated mime artist count reads as gig slots", () => {
  expect(parseGigPosting("post a gig: need 2 mime artists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two mime artists in Brooklyn, $50/hr").slots).toBe(2);
});

test("asking for a mime artist starts a gig, asking about one does not", () => {
  expect(isGigCommand("need a mime artist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for 2 mime artists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a mime artist?")).toBe(false);
});

test("a refused mime artist does not set the category or the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 bartenders, not 3 mime artists, in Brooklyn, $50/hr");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a bare mime or a mime artist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need mime type help in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mime artistx in Brooklyn, $50/hr").category).toBeUndefined();
});
